//! One WebRTC connection to one member (protocol v2): three negotiated
//! DataChannels (ctrl 0, chat 1, file 2), non-trickle ICE, an in-band
//! post-quantum handshake bound to both DTLS fingerprints, then every message
//! encrypted by a counter-based SecureChannel.
//!
//! Handshake, on the ctrl channel as cleartext JSON strings (inside DTLS): each
//! side sends a hello with its composite signing key, a fresh `pqbox-max` KEM
//! public key and a SAS commitment, signed together with both fingerprints;
//! after verifying the remote hello it encapsulates to the remote KEM key and
//! sends the ciphertext. Both shared secrets, in lo/hi order, give the session
//! secret, from which each channel derives one key per direction.
//!
//! Each peer runs as an actor task; the room talks to it with `PeerCmd` and
//! hears back through `PeerEvent`.

use crate::crypto::{
    b64u, decrypt, encrypt, from_b64u, hkdf32, normalize_fingerprint, random, rng, sas_commit, sdp_fingerprint, sha256,
    PROTOCOL_VERSION,
};
use crate::identity::{peer_id_of, verify, Identity};
use anyhow::{anyhow, bail, Result};
use bytes::BytesMut;
use pqbox::{kem, Suite};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit};
use webrtc::media_stream::track_remote::TrackRemote;
use webrtc::peer_connection::{
    MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceGatheringState, RTCIceServer, RTCPeerConnectionState, RTCSdpType, RTCSessionDescription,
    SettingEngineBuilder,
};

pub const LABELS: [&str; 3] = ["ctrl", "chat", "file"];
pub const CTRL: usize = 0;
pub const CHAT: usize = 1;
pub const FILE: usize = 2;
/// Every DataChannel message must stay under 64 KiB.
pub const MAX_MESSAGE: usize = 64 * 1024 - 1;
/// What the SecureChannel adds to a frame: counter (8) + pqbox AEAD header, nonce and tag (46).
pub const CHANNEL_OVERHEAD: usize = 8 + 46;
const GATHER_TIMEOUT: Duration = Duration::from_secs(3);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const PING_EVERY: Duration = Duration::from_secs(5);
const CHAN_SALT: &[u8] = b"veil/v2";

/// A plaintext frame inside a SecureChannel: JSON (tag 0) or binary (tag 1).
#[derive(Debug, Clone)]
pub enum Frame {
    Json(Value),
    Binary(Vec<u8>),
}

impl Frame {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Frame::Json(v) => {
                let mut out = vec![0u8];
                out.extend_from_slice(v.to_string().as_bytes());
                out
            }
            Frame::Binary(b) => {
                let mut out = vec![1u8];
                out.extend_from_slice(b);
                out
            }
        }
    }

    pub fn decode(b: &[u8]) -> Option<Frame> {
        match b.first()? {
            0 => serde_json::from_slice(&b[1..]).ok().map(Frame::Json),
            1 => Some(Frame::Binary(b[1..].to_vec())),
            _ => None,
        }
    }
}

/// msg = u64be(counter) || AEAD(key, frame, aad = u64be(counter)), pqbox XChaCha20-Poly1305 with
/// a random nonce. Counters strictly increase: replayed or reordered messages are rejected.
pub struct SecureChannel {
    send: [u8; 32],
    recv: [u8; 32],
    send_ctr: u64,
    recv_ctr: Option<u64>,
}

impl SecureChannel {
    pub fn new(send_key: &[u8; 32], recv_key: &[u8; 32]) -> Self {
        Self { send: *send_key, recv: *recv_key, send_ctr: 0, recv_ctr: None }
    }

    pub fn encrypt(&mut self, pt: &[u8]) -> Vec<u8> {
        let ctr = self.send_ctr.to_be_bytes();
        self.send_ctr += 1;
        let mut out = ctr.to_vec();
        out.extend_from_slice(&encrypt(&self.send, pt, &ctr));
        out
    }

    pub fn decrypt(&mut self, msg: &[u8]) -> Result<Vec<u8>> {
        if msg.len() < CHANNEL_OVERHEAD {
            bail!("short");
        }
        let ctr: [u8; 8] = msg[..8].try_into()?;
        let n = u64::from_be_bytes(ctr);
        if self.recv_ctr.is_some_and(|last| n <= last) {
            bail!("replay");
        }
        let pt = decrypt(&self.recv, &msg[8..], &ctr)?;
        self.recv_ctr = Some(n);
        Ok(pt)
    }
}

/// T = "veil/hs/v2" || SHA-256(bindKey) || kemPub || commit || norm(ownFp) "|" norm(otherFp): what a hello signs.
fn transcript(bind_key: &[u8], kem_pub: &[u8], commit: &[u8], own_fp: &str, other_fp: &str) -> Vec<u8> {
    let mut t = b"veil/hs/v2".to_vec();
    t.extend_from_slice(&sha256(bind_key));
    t.extend_from_slice(kem_pub);
    t.extend_from_slice(commit);
    t.extend_from_slice(format!("{}|{}", normalize_fingerprint(own_fp), normalize_fingerprint(other_fp)).as_bytes());
    t
}

/// Our hello: {"t":"hs","v":2,idPub,kemPub,commit,sig}.
pub fn hello_message(
    identity: &Identity,
    bind_key: &[u8],
    kem_pub: &[u8],
    commit: &[u8; 32],
    local_fp: &str,
    remote_fp: &str,
) -> Value {
    let sig = identity.sign(&transcript(bind_key, kem_pub, commit, local_fp, remote_fp));
    json!({
        "t": "hs", "v": PROTOCOL_VERSION, "idPub": b64u(&identity.id_pub), "kemPub": b64u(kem_pub),
        "commit": b64u(commit), "sig": b64u(&sig),
    })
}

/// A verified remote hello.
pub struct RemoteHello {
    pub id_pub: Vec<u8>,
    pub kem_pub: kem::PublicKey,
    /// The serialized KEM public key, as signed and hashed into the session.
    pub kem_pub_bytes: Vec<u8>,
    pub commit: [u8; 32],
}

/// Checks a remote hello: version, identity (its key hashes to the expected peer id), a 32-byte
/// commitment, the signature over T(remote kemPub, commit, remoteFp, localFp) and the KEM key.
pub fn check_hello(
    v: &Value,
    bind_key: &[u8],
    remote_id: &str,
    remote_fp: &str,
    local_fp: &str,
) -> Result<RemoteHello> {
    if v["v"] != PROTOCOL_VERSION {
        bail!("unsupported protocol version");
    }
    let field = |name: &str| from_b64u(v[name].as_str().unwrap_or_default());
    let (id_pub, kem_pub_bytes, commit, sig) = (field("idPub")?, field("kemPub")?, field("commit")?, field("sig")?);
    if peer_id_of(&id_pub) != remote_id {
        bail!("identity mismatch");
    }
    let commit: [u8; 32] = commit.try_into().map_err(|_| anyhow!("bad commit"))?;
    if !verify(&id_pub, &sig, &transcript(bind_key, &kem_pub_bytes, &commit, remote_fp, local_fp)) {
        bail!("bad signature");
    }
    let kem_pub = kem::PublicKey::from_bytes(&kem_pub_bytes).map_err(|_| anyhow!("bad KEM key"))?;
    Ok(RemoteHello { id_pub, kem_pub, kem_pub_bytes, commit })
}

/// The session secret, from the lo party's (smaller peer id) and the hi party's values:
/// HKDF(ikm = ss_lo || ss_hi, salt = bindKey, info = "veil/session/v2"
///   || SHA-256(kemPub_lo || kemPub_hi || ct_lo || ct_hi) || norm(fp_lo) "|" norm(fp_hi)),
/// where ct_lo is the ciphertext lo produced (to hi's kemPub) and ss_lo its shared secret.
#[allow(clippy::too_many_arguments)]
pub fn session_secret(
    bind_key: &[u8],
    lo_kem_pub: &[u8],
    hi_kem_pub: &[u8],
    ct_lo: &[u8],
    ct_hi: &[u8],
    ss_lo: &[u8],
    ss_hi: &[u8],
    fp_lo: &str,
    fp_hi: &str,
) -> [u8; 32] {
    let ikm = [ss_lo, ss_hi].concat();
    let mut info = b"veil/session/v2".to_vec();
    info.extend_from_slice(&sha256(&[lo_kem_pub, hi_kem_pub, ct_lo, ct_hi].concat()));
    info.extend_from_slice(format!("{}|{}", normalize_fingerprint(fp_lo), normalize_fingerprint(fp_hi)).as_bytes());
    hkdf32(&ikm, bind_key, &info)
}

/// Key of one channel direction: HKDF(secret, "veil/v2", "chan/{label}/{from}>{to}").
pub fn chan_key(secret: &[u8], label: &str, from: &str, to: &str) -> [u8; 32] {
    hkdf32(secret, CHAN_SALT, format!("chan/{label}/{from}>{to}").as_bytes())
}

/// The handshake values as one side sees them.
pub struct SessionInputs<'a> {
    pub bind_key: &'a [u8],
    pub me: &'a str,
    pub them: &'a str,
    pub my_kem_pub: &'a [u8],
    pub their_kem_pub: &'a [u8],
    /// The ciphertext we encapsulated to their KEM key, and its shared secret.
    pub my_ct: &'a [u8],
    pub my_ss: &'a [u8],
    /// The ciphertext they encapsulated to our KEM key, and the shared secret we decapsulated.
    pub their_ct: &'a [u8],
    pub their_ss: &'a [u8],
    pub local_fp: &'a str,
    pub remote_fp: &'a str,
}

/// [`session_secret`] with our values put in lo/hi order.
pub fn derive_session(i: &SessionInputs<'_>) -> [u8; 32] {
    if i.me < i.them {
        session_secret(
            i.bind_key,
            i.my_kem_pub,
            i.their_kem_pub,
            i.my_ct,
            i.their_ct,
            i.my_ss,
            i.their_ss,
            i.local_fp,
            i.remote_fp,
        )
    } else {
        session_secret(
            i.bind_key,
            i.their_kem_pub,
            i.my_kem_pub,
            i.their_ct,
            i.my_ct,
            i.their_ss,
            i.my_ss,
            i.remote_fp,
            i.local_fp,
        )
    }
}

/// The three SecureChannels (ctrl, chat, file) of a session secret.
pub fn session_channels(secret: &[u8], me: &str, them: &str) -> Vec<SecureChannel> {
    LABELS
        .iter()
        .map(|label| SecureChannel::new(&chan_key(secret, label, me, them), &chan_key(secret, label, them, me)))
        .collect()
}

#[derive(Debug)]
pub enum PeerEvent {
    /// A description to deliver outside the ctrl channel (bootstrap, ICE restart).
    Signal {
        kind: &'static str,
        sdp: String,
    },
    /// The handshake completed: every channel is now encrypted.
    Connected,
    /// The peer revealed the SAS nonce it had committed to: the emojis can be computed.
    Sas {
        remote_id_pub: Vec<u8>,
        local_fp: String,
        remote_fp: String,
        local_nonce: [u8; 32],
        remote_nonce: [u8; 32],
    },
    Ctrl(Value),
    Gossip(Value),
    File(Frame),
    Closed(String),
}

#[derive(Debug)]
pub enum PeerCmd {
    Remote { kind: String, sdp: String },
    Send { channel: usize, frame: Frame },
    Close(String),
}

/// Our side of the KEM exchange, between the remote hello and the remote ciphertext.
struct Exchange {
    their_kem_pub: Vec<u8>,
    my_ct: Vec<u8>,
    my_ss: kem::SharedSecret,
}

pub struct PeerOptions {
    pub identity: Arc<Identity>,
    pub remote_id: String,
    pub bind_key: [u8; 32],
    pub ice_servers: Vec<RTCIceServer>,
    pub initiator: bool,
}

enum Internal {
    Gathering(RTCIceGatheringState),
    Conn(RTCPeerConnectionState),
    Dc(usize, DataChannelEvent),
}

struct Handler {
    tx: mpsc::UnboundedSender<Internal>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        let _ = self.tx.send(Internal::Gathering(state));
    }
    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.tx.send(Internal::Conn(state));
    }
    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        // We never play media: drain it so the driver is never blocked on us.
        tokio::spawn(async move { while track.poll().await.is_some() {} });
    }
}

/// Spawns the actor. Events are tagged with `key` so the room can route them.
pub fn spawn(
    key: u64,
    opts: PeerOptions,
    events: mpsc::UnboundedSender<(u64, PeerEvent)>,
) -> mpsc::UnboundedSender<PeerCmd> {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let ev = events.clone();
        if let Err(e) = run(key, opts, cmd_rx, events).await {
            let _ = ev.send((key, PeerEvent::Closed(e.to_string())));
        }
    });
    cmd_tx
}

struct Actor {
    key: u64,
    opts: PeerOptions,
    pc: Arc<dyn PeerConnection>,
    events: mpsc::UnboundedSender<(u64, PeerEvent)>,
    internal_tx: mpsc::UnboundedSender<Internal>,
    dcs: Vec<Arc<dyn DataChannel>>,
    open: [bool; 3],
    gathered: bool,
    have_local_offer: bool,
    connected: bool,
    secure: Option<Vec<SecureChannel>>,
    /// Our hello's KEM key pair (fresh per connection) and its serialized public key.
    hs: Option<(kem::SecretKey, Vec<u8>)>,
    /// After the remote hello: its KEM key, and the ciphertext we encapsulated to it with its shared secret.
    exchange: Option<Exchange>,
    /// Our SAS nonce (committed to in our hello) and the peer's commitment (from its hello).
    sas_nonce: [u8; 32],
    remote_commit: Option<[u8; 32]>,
    sas_revealed: bool,
    local_fp: String,
    remote_fp: String,
    remote_id_pub: Vec<u8>,
    /// The last offer taken from outside: a copy of it before the link is up means our answer was lost.
    remote_offer: String,
    pending: Vec<(usize, Vec<u8>)>,
    last_heard: Instant,
    started: Instant,
    down_since: Option<Instant>,
}

async fn run(
    key: u64,
    opts: PeerOptions,
    mut cmds: mpsc::UnboundedReceiver<PeerCmd>,
    events: mpsc::UnboundedSender<(u64, PeerEvent)>,
) -> Result<()> {
    let (internal_tx, mut internal) = mpsc::unbounded_channel();
    let mut media = MediaEngine::default();
    media.register_default_codecs()?;
    // Browsers send 64 KiB+ messages; accept up to the 256 KiB WebRTC norm.
    let setting = SettingEngineBuilder::new()
        .with_sctp_max_message_size(rtc::peer_connection::configuration::setting_engine::SctpMaxMessageSize::Bounded(
            262_144,
        ))
        .build();
    let pc = PeerConnectionBuilder::new()
        .with_configuration(RTCConfigurationBuilder::new().with_ice_servers(opts.ice_servers.clone()).build())
        .with_media_engine(media)
        .with_setting_engine(setting)
        .with_handler(Arc::new(Handler { tx: internal_tx.clone() }))
        .with_udp_addrs(vec!["0.0.0.0:0".to_string()])
        .with_data_channel_send_buffer_limit(16 * 1024 * 1024)
        .build()
        .await?;
    let mut a = Actor {
        key,
        opts,
        pc: Arc::new(pc),
        events,
        internal_tx,
        dcs: Vec::new(),
        open: [false; 3],
        gathered: false,
        have_local_offer: false,
        connected: false,
        secure: None,
        hs: None,
        exchange: None,
        sas_nonce: random(),
        remote_commit: None,
        sas_revealed: false,
        local_fp: String::new(),
        remote_fp: String::new(),
        remote_id_pub: Vec::new(),
        remote_offer: String::new(),
        pending: Vec::new(),
        last_heard: Instant::now(),
        started: Instant::now(),
        down_since: None,
    };
    if a.opts.initiator {
        a.create_channels().await?;
        let offer = a.pc.create_offer(None).await?;
        a.pc.set_local_description(offer).await?;
        a.have_local_offer = true;
        a.wait_gathered(&mut internal).await;
        a.emit_description().await?;
    }
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            cmd = cmds.recv() => match cmd {
                None => break,
                Some(PeerCmd::Close(reason)) => { a.close(&reason).await; return Ok(()); }
                Some(PeerCmd::Send { channel, frame }) => a.send(channel, &frame).await,
                Some(PeerCmd::Remote { kind, sdp }) => {
                    if let Err(e) = a.accept_remote(&kind, sdp, &mut internal).await {
                        if e.to_string() == "fingerprint changed" { a.close("fingerprint changed").await; return Ok(()); }
                    }
                }
            },
            ev = internal.recv() => match ev {
                None => break,
                Some(ev) => if let Some(reason) = a.on_internal(ev).await { a.close(&reason).await; return Ok(()); },
            },
            _ = ping.tick() => {
                if a.secure.is_none() && a.started.elapsed() > CONNECT_TIMEOUT { a.close("timeout").await; return Ok(()); }
                if a.down_since.is_some_and(|d| d.elapsed() > Duration::from_secs(45)) { a.close("unreachable").await; return Ok(()); }
                if a.secure.is_some() {
                    let ts = crate::crypto::now_ms();
                    a.send(CTRL, &Frame::Json(json!({"t": "ping", "ts": ts}))).await;
                }
            }
        }
    }
    a.close("closed").await;
    Ok(())
}

/// A copy of the offer already taken, while the link is not up yet: its answer was lost on the way.
fn is_repeated_offer(last: &str, sdp: &str, secure: bool) -> bool {
    !secure && !last.is_empty() && last == sdp
}

impl Actor {
    async fn create_channels(&mut self) -> Result<()> {
        if !self.dcs.is_empty() {
            return Ok(());
        }
        for (i, label) in LABELS.iter().enumerate() {
            let init = RTCDataChannelInit { ordered: true, negotiated: Some(i as u16), ..Default::default() };
            let dc = self.pc.create_data_channel(label, Some(init)).await?;
            let tx = self.internal_tx.clone();
            let poll = dc.clone();
            tokio::spawn(async move {
                while let Some(ev) = poll.poll().await {
                    if tx.send(Internal::Dc(i, ev)).is_err() {
                        break;
                    }
                }
            });
            self.dcs.push(dc);
        }
        Ok(())
    }

    async fn wait_gathered(&mut self, internal: &mut mpsc::UnboundedReceiver<Internal>) {
        if self.gathered {
            return;
        }
        let deadline = tokio::time::sleep(GATHER_TIMEOUT);
        tokio::pin!(deadline);
        let mut deferred = Vec::new();
        loop {
            tokio::select! {
                _ = &mut deadline => break,
                ev = internal.recv() => match ev {
                    Some(Internal::Gathering(RTCIceGatheringState::Complete)) => { self.gathered = true; break; }
                    Some(other) => deferred.push(other),
                    None => break,
                },
            }
        }
        // Events that arrived while waiting are replayed in order.
        for ev in deferred {
            let _ = self.internal_tx.send(ev);
        }
    }

    async fn emit_description(&mut self) -> Result<()> {
        let Some(desc) = self.pc.local_description().await else { return Ok(()) };
        if self.local_fp.is_empty() {
            self.local_fp = sdp_fingerprint(&desc.sdp);
        }
        let kind = if desc.sdp_type == RTCSdpType::Offer { "offer" } else { "answer" };
        if self.secure.is_some() && self.connected && self.open[CTRL] {
            self.send(CTRL, &Frame::Json(json!({"t": "sdp", "type": kind, "sdp": desc.sdp}))).await;
        } else {
            let _ = self.events.send((self.key, PeerEvent::Signal { kind, sdp: desc.sdp }));
        }
        Ok(())
    }

    async fn accept_remote(
        &mut self,
        kind: &str,
        sdp: String,
        internal: &mut mpsc::UnboundedReceiver<Internal>,
    ) -> Result<()> {
        let fp = sdp_fingerprint(&sdp);
        if !self.remote_fp.is_empty() && !fp.is_empty() && fp != self.remote_fp {
            bail!("fingerprint changed");
        }
        let polite = self.opts.identity.peer_id < self.opts.remote_id;
        if kind == "offer" && is_repeated_offer(&self.remote_offer, &sdp, self.secure.is_some()) {
            // The other side sent its offer again: send the same answer back, no renegotiation.
            if self.pc.local_description().await.is_some_and(|d| d.sdp_type == RTCSdpType::Answer) {
                self.emit_description().await?;
            }
            return Ok(());
        }
        if kind == "offer" {
            self.remote_offer.clone_from(&sdp);
            if self.have_local_offer {
                // Glare: the impolite side keeps its offer, the polite one rolls back.
                if !polite {
                    return Ok(());
                }
                self.pc.set_local_description(RTCSessionDescription::rollback(None)?).await?;
                self.have_local_offer = false;
            }
            self.pc.set_remote_description(RTCSessionDescription::offer(sdp)?).await?;
            if self.remote_fp.is_empty() {
                self.remote_fp = fp;
            }
            self.create_channels().await?;
            let answer = self.pc.create_answer(None).await?;
            self.pc.set_local_description(answer).await?;
            self.wait_gathered(internal).await;
            self.emit_description().await?;
        } else if kind == "answer" && self.have_local_offer {
            self.pc.set_remote_description(RTCSessionDescription::answer(sdp)?).await?;
            self.have_local_offer = false;
            if self.remote_fp.is_empty() {
                self.remote_fp = fp;
            }
        }
        Ok(())
    }

    /// Returns a close reason when the connection must end.
    async fn on_internal(&mut self, ev: Internal) -> Option<String> {
        match ev {
            Internal::Gathering(s) => self.gathered = s == RTCIceGatheringState::Complete,
            Internal::Conn(s) => match s {
                RTCPeerConnectionState::Connected => {
                    self.connected = true;
                    self.down_since = None;
                }
                RTCPeerConnectionState::Disconnected | RTCPeerConnectionState::Failed => {
                    self.connected = false;
                    self.down_since.get_or_insert_with(Instant::now);
                }
                RTCPeerConnectionState::Closed => return Some("closed".into()),
                _ => {}
            },
            Internal::Dc(i, DataChannelEvent::OnOpen) => {
                self.open[i] = true;
                if i == CTRL {
                    self.start_handshake().await;
                }
            }
            Internal::Dc(CTRL, DataChannelEvent::OnClose) => return Some("channel closed".into()),
            Internal::Dc(i, DataChannelEvent::OnMessage(msg)) => {
                self.last_heard = Instant::now();
                if msg.is_string {
                    if i == CTRL && self.secure.is_none() {
                        if let Ok(v) = serde_json::from_slice::<Value>(&msg.data) {
                            if let Err(e) = self.on_handshake(&v).await {
                                return Some(format!("handshake failed: {e}"));
                            }
                        }
                    }
                } else if self.secure.is_none() {
                    self.pending.push((i, msg.data.to_vec()));
                } else if let Some(reason) = self.on_secure_message(i, &msg.data).await {
                    return Some(reason);
                }
            }
            Internal::Dc(..) => {}
        }
        None
    }

    async fn start_handshake(&mut self) {
        if self.hs.is_some() || self.secure.is_some() {
            return;
        }
        if let Some(d) = self.pc.local_description().await {
            self.local_fp = sdp_fingerprint(&d.sdp);
        }
        if let Some(d) = self.pc.remote_description().await {
            self.remote_fp = sdp_fingerprint(&d.sdp);
        }
        let kem_sk = kem::SecretKey::generate(Suite::Max, &mut rng()).expect("KEM key generation");
        let kem_pub = kem_sk.public_key().to_bytes();
        let hello = hello_message(
            &self.opts.identity,
            &self.opts.bind_key,
            &kem_pub,
            &sas_commit(&self.sas_nonce),
            &self.local_fp,
            &self.remote_fp,
        );
        self.hs = Some((kem_sk, kem_pub));
        if let Some(dc) = self.dcs.get(CTRL) {
            let _ = dc.send_text(&hello.to_string()).await;
        }
    }

    /// Cleartext handshake messages on ctrl: the remote hello, then its KEM ciphertext.
    async fn on_handshake(&mut self, v: &Value) -> Result<()> {
        match v["t"].as_str() {
            Some("hs") => self.on_hello(v).await,
            Some("kem") => self.on_kem(v).await,
            _ => Ok(()),
        }
    }

    /// Verifies the remote hello, encapsulates to its KEM key and sends the ciphertext.
    async fn on_hello(&mut self, v: &Value) -> Result<()> {
        if self.hs.is_none() {
            self.start_handshake().await;
        }
        if self.exchange.is_some() {
            bail!("unexpected hello");
        }
        let hello = check_hello(v, &self.opts.bind_key, &self.opts.remote_id, &self.remote_fp, &self.local_fp)?;
        let (ct, ss) = hello.kem_pub.encapsulate(&mut rng()).map_err(|_| anyhow!("encapsulation failed"))?;
        let ct = ct.to_bytes();
        let msg = json!({"t": "kem", "ct": b64u(&ct)}).to_string();
        self.remote_id_pub = hello.id_pub;
        self.remote_commit = Some(hello.commit);
        self.exchange = Some(Exchange { their_kem_pub: hello.kem_pub_bytes, my_ct: ct, my_ss: ss });
        if let Some(dc) = self.dcs.get(CTRL) {
            dc.send_text(&msg).await.map_err(|e| anyhow!("send: {e}"))?;
        }
        Ok(())
    }

    /// Decapsulates the remote ciphertext and derives the session; then reveals our SAS nonce.
    async fn on_kem(&mut self, v: &Value) -> Result<()> {
        let ex = self.exchange.take().ok_or_else(|| anyhow!("KEM ciphertext before hello"))?;
        let (kem_sk, my_kem_pub) = self.hs.take().ok_or_else(|| anyhow!("no handshake"))?;
        let their_ct = from_b64u(v["ct"].as_str().unwrap_or_default())?;
        let ct = kem::Ciphertext::from_bytes(&their_ct).map_err(|_| anyhow!("bad KEM ciphertext"))?;
        let their_ss = kem_sk.decapsulate(&ct).map_err(|_| anyhow!("bad KEM ciphertext"))?;
        let me = self.opts.identity.peer_id.clone();
        let secret = derive_session(&SessionInputs {
            bind_key: &self.opts.bind_key,
            me: &me,
            them: &self.opts.remote_id,
            my_kem_pub: &my_kem_pub,
            their_kem_pub: &ex.their_kem_pub,
            my_ct: &ex.my_ct,
            my_ss: ex.my_ss.as_bytes(),
            their_ct: &their_ct,
            their_ss: their_ss.as_bytes(),
            local_fp: &self.local_fp,
            remote_fp: &self.remote_fp,
        });
        self.secure = Some(session_channels(&secret, &me, &self.opts.remote_id));
        let _ = self.events.send((self.key, PeerEvent::Connected));
        // The peer committed to its SAS nonce in its hello: ours can be revealed now.
        let nonce = b64u(&self.sas_nonce);
        self.send(CTRL, &Frame::Json(json!({"t": "sas", "nonce": nonce}))).await;
        for (i, data) in std::mem::take(&mut self.pending) {
            if self.on_secure_message(i, &data).await.is_some() {
                break;
            }
        }
        Ok(())
    }

    async fn on_secure_message(&mut self, i: usize, data: &[u8]) -> Option<String> {
        let chans = self.secure.as_mut()?;
        let Ok(pt) = chans[i].decrypt(data) else { return Some("decryption failed".into()) };
        let frame = Frame::decode(&pt)?;
        match (i, frame) {
            (FILE, f) => {
                let _ = self.events.send((self.key, PeerEvent::File(f)));
            }
            (CHAT, Frame::Json(v)) => {
                let _ = self.events.send((self.key, PeerEvent::Gossip(v)));
            }
            (CTRL, Frame::Json(v)) => match v["t"].as_str() {
                Some("ping") => {
                    let ts = v["ts"].clone();
                    self.send(CTRL, &Frame::Json(json!({"t": "pong", "ts": ts}))).await;
                }
                Some("pong") => {}
                Some("bye") => return Some("left".into()),
                Some("sas") => {
                    // A nonce that does not open the peer's commitment: it changed its mind after seeing ours.
                    // Malformed: ignored, as the web app's decoder does.
                    let nonce = from_b64u(v["nonce"].as_str().unwrap_or_default()).ok()?;
                    let nonce: [u8; 32] = nonce.try_into().ok()?;
                    if self.remote_commit != Some(sas_commit(&nonce)) {
                        return Some("sas commit mismatch".into());
                    }
                    if !std::mem::replace(&mut self.sas_revealed, true) {
                        let _ = self.events.send((
                            self.key,
                            PeerEvent::Sas {
                                remote_id_pub: self.remote_id_pub.clone(),
                                local_fp: self.local_fp.clone(),
                                remote_fp: self.remote_fp.clone(),
                                local_nonce: self.sas_nonce,
                                remote_nonce: nonce,
                            },
                        ));
                    }
                }
                Some("sdp") => {
                    let kind = v["type"].as_str().unwrap_or_default().to_string();
                    let sdp = v["sdp"].as_str().unwrap_or_default().to_string();
                    // Renegotiation (e.g. the other side adding media) travels over ctrl.
                    if self.accept_remote_inline(&kind, sdp).await.is_err() {
                        return Some("fingerprint changed".into());
                    }
                }
                _ => {
                    let _ = self.events.send((self.key, PeerEvent::Ctrl(v)));
                }
            },
            _ => {}
        }
        None
    }

    /// Renegotiation received on ctrl: same as `accept_remote`, without waiting on gathering
    /// (no ICE restart over a working ctrl channel, so candidates are already known).
    async fn accept_remote_inline(&mut self, kind: &str, sdp: String) -> Result<()> {
        let fp = sdp_fingerprint(&sdp);
        if !self.remote_fp.is_empty() && !fp.is_empty() && fp != self.remote_fp {
            bail!("fingerprint changed");
        }
        if kind == "offer" {
            let polite = self.opts.identity.peer_id < self.opts.remote_id;
            if self.have_local_offer {
                if !polite {
                    return Ok(());
                }
                self.pc.set_local_description(RTCSessionDescription::rollback(None)?).await?;
                self.have_local_offer = false;
            }
            self.pc.set_remote_description(RTCSessionDescription::offer(sdp)?).await?;
            let answer = self.pc.create_answer(None).await?;
            self.pc.set_local_description(answer).await?;
            self.emit_description().await?;
        } else if kind == "answer" && self.have_local_offer {
            self.pc.set_remote_description(RTCSessionDescription::answer(sdp)?).await?;
            self.have_local_offer = false;
        }
        Ok(())
    }

    async fn send(&mut self, channel: usize, frame: &Frame) {
        let Some(chans) = self.secure.as_mut() else { return };
        if !self.open[channel] {
            return;
        }
        let sealed = chans[channel].encrypt(&frame.encode());
        if sealed.len() > MAX_MESSAGE {
            if std::env::var_os("VEIL_DEBUG").is_some() {
                eprintln!("[debug] dropped a {}-byte message on {}: over 64 KiB", sealed.len(), LABELS[channel]);
            }
            return;
        }
        if let Some(dc) = self.dcs.get(channel) {
            let _ = dc.send(BytesMut::from(&sealed[..])).await;
        }
    }

    async fn close(&mut self, reason: &str) {
        if reason == "leaving" && self.secure.is_some() {
            self.send(CTRL, &Frame::Json(json!({"t": "bye"}))).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let _ = self.pc.close().await;
        let _ = self.events.send((self.key, PeerEvent::Closed(reason.to_string())));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secure_channel_round_trip_and_replay() {
        let k1 = [1u8; 32];
        let k2 = [2u8; 32];
        let mut a = SecureChannel::new(&k1, &k2);
        let mut b = SecureChannel::new(&k2, &k1);
        let m0 = a.encrypt(b"zero");
        let m1 = a.encrypt(b"one");
        assert_eq!(m1.len(), 3 + CHANNEL_OVERHEAD);
        assert_eq!(&m1[..8], &1u64.to_be_bytes());
        assert_eq!(b.decrypt(&m1).unwrap(), b"one");
        assert!(b.decrypt(&m0).is_err(), "reordered");
        assert!(b.decrypt(&m1).is_err(), "replayed");
    }

    #[test]
    fn secure_channel_rejects_tampering_and_other_keys() {
        let (k1, k2) = ([1u8; 32], [2u8; 32]);
        let mut a = SecureChannel::new(&k1, &k2);
        let m = a.encrypt(b"payload");
        for i in [0, 7, 8, 20, m.len() - 1] {
            let mut bad = m.clone();
            bad[i] ^= 1;
            assert!(SecureChannel::new(&k2, &k1).decrypt(&bad).is_err(), "flipped byte {i}");
        }
        assert!(SecureChannel::new(&k2, &[3u8; 32]).decrypt(&m).is_err(), "other key");
        assert_eq!(SecureChannel::new(&k2, &k1).decrypt(&m).unwrap(), b"payload");
    }

    struct Side {
        id: Identity,
        kem_sk: kem::SecretKey,
        kem_pub: Vec<u8>,
        nonce: [u8; 32],
        fp: &'static str,
    }

    fn side(fp: &'static str) -> Side {
        let kem_sk = kem::SecretKey::generate(Suite::Max, &mut rng()).unwrap();
        let kem_pub = kem_sk.public_key().to_bytes();
        Side { id: Identity::generate(), kem_sk, kem_pub, nonce: random(), fp }
    }

    /// Runs the handshake between two sides and returns both sides' session secrets.
    fn handshake(bind: &[u8; 32], a: &Side, b: &Side) -> ([u8; 32], [u8; 32]) {
        let hello_a = hello_message(&a.id, bind, &a.kem_pub, &sas_commit(&a.nonce), a.fp, b.fp);
        let hello_b = hello_message(&b.id, bind, &b.kem_pub, &sas_commit(&b.nonce), b.fp, a.fp);
        // Each side checks the other's hello, then encapsulates to its KEM key.
        let seen_by_a = check_hello(&hello_b, bind, &b.id.peer_id, b.fp, a.fp).unwrap();
        let seen_by_b = check_hello(&hello_a, bind, &a.id.peer_id, a.fp, b.fp).unwrap();
        assert_eq!(seen_by_a.commit, sas_commit(&b.nonce));
        assert_eq!(seen_by_b.id_pub, a.id.id_pub);
        let (ct_a, ss_a) = seen_by_a.kem_pub.encapsulate(&mut rng()).unwrap();
        let (ct_b, ss_b) = seen_by_b.kem_pub.encapsulate(&mut rng()).unwrap();
        // The ciphertexts travel as bytes and are decapsulated on the other side.
        let (ct_a, ct_b) = (ct_a.to_bytes(), ct_b.to_bytes());
        let ss_b_at_a = a.kem_sk.decapsulate(&kem::Ciphertext::from_bytes(&ct_b).unwrap()).unwrap();
        let ss_a_at_b = b.kem_sk.decapsulate(&kem::Ciphertext::from_bytes(&ct_a).unwrap()).unwrap();
        let secret_a = derive_session(&SessionInputs {
            bind_key: bind,
            me: &a.id.peer_id,
            them: &b.id.peer_id,
            my_kem_pub: &a.kem_pub,
            their_kem_pub: &seen_by_a.kem_pub_bytes,
            my_ct: &ct_a,
            my_ss: ss_a.as_bytes(),
            their_ct: &ct_b,
            their_ss: ss_b_at_a.as_bytes(),
            local_fp: a.fp,
            remote_fp: b.fp,
        });
        let secret_b = derive_session(&SessionInputs {
            bind_key: bind,
            me: &b.id.peer_id,
            them: &a.id.peer_id,
            my_kem_pub: &b.kem_pub,
            their_kem_pub: &seen_by_b.kem_pub_bytes,
            my_ct: &ct_b,
            my_ss: ss_b.as_bytes(),
            their_ct: &ct_a,
            their_ss: ss_a_at_b.as_bytes(),
            local_fp: b.fp,
            remote_fp: a.fp,
        });
        (secret_a, secret_b)
    }

    #[test]
    fn handshake_derives_the_same_session_on_both_sides() {
        let bind = [7u8; 32];
        let (a, b) = (side("sha-256 aa:aa"), side("SHA-256 BB:BB"));
        let (sa, sb) = handshake(&bind, &a, &b);
        assert_eq!(sa, sb);
        // A fresh handshake (new encapsulations) gives a new session.
        let (sa2, _) = handshake(&bind, &a, &b);
        assert_ne!(sa, sa2);
        let mut ca = session_channels(&sa, &a.id.peer_id, &b.id.peer_id);
        let mut cb = session_channels(&sb, &b.id.peer_id, &a.id.peer_id);
        for i in [CTRL, CHAT, FILE] {
            let m = ca[i].encrypt(LABELS[i].as_bytes());
            assert_eq!(cb[i].decrypt(&m).unwrap(), LABELS[i].as_bytes());
            let back = cb[i].encrypt(b"back");
            assert_eq!(ca[i].decrypt(&back).unwrap(), b"back");
        }
        // Channels and directions use distinct keys.
        let m = ca[CTRL].encrypt(b"x");
        assert!(cb[CHAT].decrypt(&m).is_err());
        let own = ca[CTRL].encrypt(b"x");
        assert!(ca[CTRL].decrypt(&own).is_err());
    }

    #[test]
    fn session_secret_is_bound_to_every_input() {
        let (bind, kp_lo, kp_hi, ct_lo, ct_hi, ss_lo, ss_hi) =
            ([1u8; 32], [2u8; 8], [3u8; 8], [4u8; 8], [5u8; 8], [6u8; 32], [7u8; 32]);
        let base = session_secret(&bind, &kp_lo, &kp_hi, &ct_lo, &ct_hi, &ss_lo, &ss_hi, "sha-256 aa", "sha-256 bb");
        // Fingerprints are normalized.
        assert_eq!(
            base,
            session_secret(&bind, &kp_lo, &kp_hi, &ct_lo, &ct_hi, &ss_lo, &ss_hi, "SHA-256 AA", "sha-256 BB")
        );
        let others = [
            session_secret(&[9u8; 32], &kp_lo, &kp_hi, &ct_lo, &ct_hi, &ss_lo, &ss_hi, "sha-256 aa", "sha-256 bb"),
            session_secret(&bind, &kp_hi, &kp_lo, &ct_lo, &ct_hi, &ss_lo, &ss_hi, "sha-256 aa", "sha-256 bb"),
            session_secret(&bind, &kp_lo, &kp_hi, &ct_hi, &ct_lo, &ss_lo, &ss_hi, "sha-256 aa", "sha-256 bb"),
            session_secret(&bind, &kp_lo, &kp_hi, &ct_lo, &ct_hi, &ss_hi, &ss_lo, "sha-256 aa", "sha-256 bb"),
            session_secret(&bind, &kp_lo, &kp_hi, &ct_lo, &ct_hi, &ss_lo, &ss_hi, "sha-256 bb", "sha-256 aa"),
        ];
        assert!(others.iter().all(|o| *o != base));
        assert_ne!(chan_key(&base, "ctrl", "a", "b"), chan_key(&base, "ctrl", "b", "a"));
        assert_ne!(chan_key(&base, "ctrl", "a", "b"), chan_key(&base, "chat", "a", "b"));
    }

    #[test]
    fn hellos_are_checked() {
        let bind = [7u8; 32];
        let (a, b) = (side("sha-256 aa"), side("sha-256 bb"));
        let hello = hello_message(&a.id, &bind, &a.kem_pub, &sas_commit(&a.nonce), a.fp, b.fp);
        assert_eq!(hello["v"], 2);
        assert!(hello.get("csig").is_none() && hello.get("xPub").is_none() && hello.get("edPub").is_none());
        assert!(check_hello(&hello, &bind, &a.id.peer_id, a.fp, b.fp).is_ok());
        assert!(check_hello(&hello, &bind, &b.id.peer_id, a.fp, b.fp).is_err(), "other identity");
        assert!(check_hello(&hello, &[8u8; 32], &a.id.peer_id, a.fp, b.fp).is_err(), "other room");
        assert!(check_hello(&hello, &bind, &a.id.peer_id, b.fp, a.fp).is_err(), "swapped fingerprints");
        assert!(check_hello(&hello, &bind, &a.id.peer_id, "sha-256 cc", b.fp).is_err(), "other DTLS session");
        let mut h = hello.clone();
        h["kemPub"] = json!(b64u(&b.kem_pub));
        assert!(check_hello(&h, &bind, &a.id.peer_id, a.fp, b.fp).is_err(), "substituted KEM key");
        let mut h = hello.clone();
        h["commit"] = json!(b64u(&sas_commit(&b.nonce)));
        assert!(check_hello(&h, &bind, &a.id.peer_id, a.fp, b.fp).is_err(), "substituted commitment");
        let mut h = hello.clone();
        h["commit"] = json!(b64u(&[0u8; 16]));
        assert!(check_hello(&h, &bind, &a.id.peer_id, a.fp, b.fp).is_err(), "short commitment");
        let mut h = hello.clone();
        h.as_object_mut().unwrap().remove("commit");
        assert!(check_hello(&h, &bind, &a.id.peer_id, a.fp, b.fp).is_err(), "commitment is mandatory");
        let mut h = hello.clone();
        h["v"] = json!(1);
        assert!(check_hello(&h, &bind, &a.id.peer_id, a.fp, b.fp).is_err(), "version 1");
        // Wire sizes: the handshake messages are far below 64 KiB.
        assert!(hello.to_string().len() < 16 * 1024);
    }

    #[test]
    fn another_kem_key_does_not_decapsulate_the_shared_secret() {
        let (b, other) = (side("sha-256 bb"), side("sha-256 cc"));
        let (ct, ss) = kem::PublicKey::from_bytes(&b.kem_pub).unwrap().encapsulate(&mut rng()).unwrap();
        assert_eq!(b.kem_sk.decapsulate(&ct).unwrap().as_bytes(), ss.as_bytes());
        assert_ne!(other.kem_sk.decapsulate(&ct).unwrap().as_bytes(), ss.as_bytes());
    }

    #[test]
    fn a_repeated_offer_is_only_recognized_before_the_link_is_up() {
        assert!(is_repeated_offer("v=0 a", "v=0 a", false));
        assert!(!is_repeated_offer("v=0 a", "v=0 b", false));
        assert!(!is_repeated_offer("", "", false));
        // Once connected, a description from outside is an ICE restart: always applied.
        assert!(!is_repeated_offer("v=0 a", "v=0 a", true));
    }

    #[test]
    fn frames() {
        let f = Frame::Json(json!({"t": "ping", "ts": 1}));
        assert!(matches!(Frame::decode(&f.encode()), Some(Frame::Json(v)) if v["t"] == "ping"));
        assert!(matches!(Frame::decode(&Frame::Binary(vec![9]).encode()), Some(Frame::Binary(b)) if b == vec![9]));
    }
}
