//! Ephemeral identity, static session KEM key and group sender keys (protocol v2).
//!
//! - Identity: a `pqbox-max` composite signing key pair (ML-DSA-87 + ECDSA P-384), fresh per
//!   session; the peer id is a hash of its serialized public key.
//! - Static key: a `pqbox-max` KEM key pair (ML-KEM-1024 + ECDH P-384), fresh per session and
//!   announced in presence, to which members seal sender keys and mesh-routed offers/answers.
//! - Sender keys: one random 32-byte XChaCha20-Poly1305 key per author, wrapped in a sealed box
//!   for each member.

use crate::crypto::{b64u, decrypt, encrypt, from_b64u, random, rng, sha256};
use anyhow::{anyhow, Result};
use pqbox::{kem, sign, Suite};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const ROTATE_AFTER: Duration = Duration::from_secs(600);
pub const ROTATE_MESSAGES: u64 = 10_000;
const KEEP_REMOTE_KEYS: usize = 4;
/// At most this many wraps per skey frame, so the gossip frame stays well under 64 KiB.
pub const MAX_WRAPS_PER_FRAME: usize = 8;

pub struct Identity {
    signing: sign::SecretKey,
    /// Serialized signing public key (with its pqbox header).
    pub id_pub: Vec<u8>,
    pub peer_id: String,
}

/// hex(SHA-256("veil/id/v2" || idPub))[0..20].
pub fn peer_id_of(id_pub: &[u8]) -> String {
    let mut data = b"veil/id/v2".to_vec();
    data.extend_from_slice(id_pub);
    hex::encode(sha256(&data))[..20].to_string()
}

/// Composite signature verification; any parse error (other suite, wrong length) is invalid.
pub fn verify(id_pub: &[u8], sig: &[u8], data: &[u8]) -> bool {
    let (Ok(pk), Ok(sig)) = (sign::PublicKey::from_bytes(id_pub), sign::Signature::from_bytes(sig)) else {
        return false;
    };
    pk.verify(data, &sig).is_ok()
}

impl Identity {
    pub fn generate() -> Self {
        let signing = sign::SecretKey::generate(Suite::Max, &mut rng()).expect("signing key generation");
        let id_pub = signing.public_key().to_bytes();
        Self { peer_id: peer_id_of(&id_pub), id_pub, signing }
    }

    /// Serialized composite signature.
    pub fn sign(&self, data: &[u8]) -> Vec<u8> {
        self.signing.sign(data, &mut rng()).expect("signing").to_bytes()
    }
}

/// Static KEM key for the session: members seal sender keys and routed signaling to it.
pub struct StaticKey {
    secret: kem::SecretKey,
    /// Serialized KEM public key (with its pqbox header).
    pub public: Vec<u8>,
}

impl StaticKey {
    pub fn generate() -> Self {
        Self::from_secret(kem::SecretKey::generate(Suite::Max, &mut rng()).expect("KEM key generation"))
    }

    fn from_secret(secret: kem::SecretKey) -> Self {
        let public = secret.public_key().to_bytes();
        Self { secret, public }
    }

    /// From a serialized pqbox KEM secret key.
    #[cfg(test)]
    pub fn from_secret_bytes(bytes: &[u8]) -> Result<Self> {
        Ok(Self::from_secret(kem::SecretKey::from_bytes(bytes).map_err(|e| anyhow!("bad KEM secret key: {e}"))?))
    }

    /// Opens a box sealed to our public key and checks it starts with `prefix`; returns the rest.
    fn open_prefixed(&self, sealed: &[u8], prefix: &[u8]) -> Option<Vec<u8>> {
        let plain = pqbox::open(&self.secret, sealed).ok()?;
        plain.strip_prefix(prefix).map(<[u8]>::to_vec)
    }
}

/// Seals `prefix || plaintext` to a serialized KEM public key.
fn seal_prefixed(kem_pub: &[u8], prefix: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    let pk = kem::PublicKey::from_bytes(kem_pub).map_err(|_| anyhow!("bad KEM public key"))?;
    let mut msg = prefix.to_vec();
    msg.extend_from_slice(plaintext);
    pqbox::seal(&pk, &msg, &mut rng()).map_err(|_| anyhow!("sealing failed"))
}

/// The wrap plaintext prefix: "veil/skwrap/v2|{author}|{recipient}|" || u32be(keyId).
fn wrap_prefix(author: &str, recipient: &str, key_id: u32) -> Vec<u8> {
    let mut a = format!("veil/skwrap/v2|{author}|{recipient}|").into_bytes();
    a.extend_from_slice(&key_id.to_be_bytes());
    a
}

fn data_aad(author: &str, key_id: u32) -> Vec<u8> {
    let mut a = format!("veil/sk/v2|{author}|").into_bytes();
    a.extend_from_slice(&key_id.to_be_bytes());
    a
}

/// seal(R.kemPub, wrap prefix || raw).
pub fn wrap_sender_key(kem_pub: &[u8], author: &str, recipient: &str, key_id: u32, raw: &[u8; 32]) -> Result<Vec<u8>> {
    seal_prefixed(kem_pub, &wrap_prefix(author, recipient, key_id), raw)
}

/// Opens a wrap sealed to us: the plaintext must be the expected prefix followed by exactly 32 bytes.
pub fn unwrap_sender_key(statik: &StaticKey, author: &str, me: &str, key_id: u32, sealed: &[u8]) -> Option<[u8; 32]> {
    statik.open_prefixed(sealed, &wrap_prefix(author, me, key_id))?.try_into().ok()
}

fn routed_prefix(from: &str, to: &str) -> Vec<u8> {
    format!("veil/sig/v2|{from}|{to}|").into_bytes()
}

/// A mesh-routed offer/answer: seal(target.kemPub, "veil/sig/v2|{from}|{to}|" || JSON).
pub fn seal_routed(kem_pub: &[u8], from: &str, to: &str, json: &[u8]) -> Result<Vec<u8>> {
    seal_prefixed(kem_pub, &routed_prefix(from, to), json)
}

/// Opens a routed message sealed to us by `from`; returns its JSON bytes.
pub fn open_routed(statik: &StaticKey, from: &str, me: &str, sealed: &[u8]) -> Option<Vec<u8>> {
    statik.open_prefixed(sealed, &routed_prefix(from, me))
}

pub enum Decrypted {
    Ok(Vec<u8>),
    UnknownKey,
    Invalid,
}

/// Our sender key, and the ones members wrapped for us.
pub struct SenderKeys {
    pub key_id: u32,
    raw: [u8; 32],
    created: Instant,
    count: u64,
    remote: HashMap<String, Vec<(u32, [u8; 32])>>,
}

impl SenderKeys {
    pub fn new() -> Self {
        let mut s = Self { key_id: 0, raw: [0; 32], created: Instant::now(), count: 0, remote: HashMap::new() };
        s.rotate();
        s
    }

    pub fn rotate(&mut self) {
        let mut id = u32::from_be_bytes(random());
        if id == self.key_id {
            id = id.wrapping_add(1);
        }
        self.key_id = id;
        self.raw = *pqbox::aead::generate_key(&mut rng());
        self.created = Instant::now();
        self.count = 0;
    }

    pub fn needs_rotation(&self) -> bool {
        self.created.elapsed() >= ROTATE_AFTER || self.count >= ROTATE_MESSAGES
    }

    pub fn has_key(&self, author: &str, key_id: u32) -> bool {
        self.remote.get(author).is_some_and(|l| l.iter().any(|(id, _)| *id == key_id))
    }

    /// skey bodies `{keyId, wraps: {peerId: sealed key}}` for the given `(peerId, kemPub)`
    /// recipients, at most [`MAX_WRAPS_PER_FRAME`] wraps each (same keyId). Recipients whose
    /// KEM key does not parse are skipped; no recipient, no body.
    pub fn wrap(&self, me: &str, recipients: &[(String, Vec<u8>)]) -> Vec<Value> {
        let wraps: Vec<(String, String)> = recipients
            .iter()
            .filter(|(id, _)| id != me)
            .filter_map(|(id, kem_pub)| {
                let sealed = wrap_sender_key(kem_pub, me, id, self.key_id, &self.raw).ok()?;
                Some((id.clone(), b64u(&sealed)))
            })
            .collect();
        wraps
            .chunks(MAX_WRAPS_PER_FRAME)
            .map(|chunk| {
                let wraps: Map<String, Value> = chunk.iter().map(|(id, w)| (id.clone(), json!(w))).collect();
                json!({"keyId": self.key_id, "wraps": wraps})
            })
            .collect()
    }

    pub fn receive(&mut self, me: &str, statik: &StaticKey, author: &str, body: &Value) -> bool {
        let (Some(key_id), Some(wrapped)) = (body["keyId"].as_u64(), body["wraps"][me].as_str()) else {
            return false;
        };
        let Ok(key_id) = u32::try_from(key_id) else { return false };
        let Ok(wrapped) = from_b64u(wrapped) else { return false };
        let Some(raw) = unwrap_sender_key(statik, author, me, key_id, &wrapped) else { return false };
        let list = self.remote.entry(author.to_string()).or_default();
        if !list.iter().any(|(id, _)| *id == key_id) {
            list.insert(0, (key_id, raw));
            list.truncate(KEEP_REMOTE_KEYS);
        }
        true
    }

    /// data = u32be(keyId) || AEAD(raw, payload, aad = "veil/sk/v2|{author}|" || u32be(keyId)).
    pub fn encrypt(&mut self, me: &str, payload: &[u8]) -> Vec<u8> {
        self.count += 1;
        let mut out = self.key_id.to_be_bytes().to_vec();
        out.extend_from_slice(&encrypt(&self.raw, payload, &data_aad(me, self.key_id)));
        out
    }

    pub fn decrypt(&self, author: &str, data: &[u8]) -> Decrypted {
        if data.len() < 4 {
            return Decrypted::Invalid;
        }
        let key_id = u32::from_be_bytes(data[..4].try_into().expect("4 bytes"));
        let Some((_, raw)) = self.remote.get(author).and_then(|l| l.iter().find(|(id, _)| *id == key_id)) else {
            return Decrypted::UnknownKey;
        };
        match decrypt(raw, &data[4..], &data_aad(author, key_id)) {
            Ok(pt) => Decrypted::Ok(pt),
            Err(_) => Decrypted::Invalid,
        }
    }

    pub fn forget(&mut self, author: &str) {
        self.remote.remove(author);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{ID_PUB_B64_LEN, SIG_B64_LEN};

    #[test]
    fn wrap_and_rotate() {
        let (a, b, gone) = (Identity::generate(), Identity::generate(), Identity::generate());
        let (sb, sg) = (StaticKey::generate(), StaticKey::generate());
        let mut ka = SenderKeys::new();
        let mut kb = SenderKeys::new();
        let mut kg = SenderKeys::new();
        let all = vec![(b.peer_id.clone(), sb.public.clone()), (gone.peer_id.clone(), sg.public.clone())];
        let bodies = ka.wrap(&a.peer_id, &all);
        assert_eq!(bodies.len(), 1);
        assert!(bodies[0].get("xPub").is_none());
        assert!(kb.receive(&b.peer_id, &sb, &a.peer_id, &bodies[0]));
        assert!(kg.receive(&gone.peer_id, &sg, &a.peer_id, &bodies[0]));
        ka.rotate();
        let bodies = ka.wrap(&a.peer_id, &all[..1]);
        assert!(kb.receive(&b.peer_id, &sb, &a.peer_id, &bodies[0]));
        assert!(!kg.receive(&gone.peer_id, &sg, &a.peer_id, &bodies[0]));
        let ct = ka.encrypt(&a.peer_id, b"after");
        assert!(matches!(kb.decrypt(&a.peer_id, &ct), Decrypted::Ok(p) if p == b"after"));
        assert!(matches!(kg.decrypt(&a.peer_id, &ct), Decrypted::UnknownKey));
        // Tampered data, or data claimed by another author.
        let mut bad = ct.clone();
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert!(matches!(kb.decrypt(&a.peer_id, &bad), Decrypted::Invalid));
        assert!(matches!(kb.decrypt(&gone.peer_id, &ct), Decrypted::UnknownKey));
    }

    #[test]
    fn wraps_are_bound_to_author_recipient_key_id_and_kem_key() {
        let raw = [5u8; 32];
        let (me, other) = (StaticKey::generate(), StaticKey::generate());
        let (a, r) = ("aaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbb");
        let sealed = wrap_sender_key(&me.public, a, r, 42, &raw).unwrap();
        assert_eq!(sealed.len(), 1711 + wrap_prefix(a, r, 42).len() + 32, "sealed-box overhead");
        assert_eq!(unwrap_sender_key(&me, a, r, 42, &sealed), Some(raw));
        assert_eq!(unwrap_sender_key(&other, a, r, 42, &sealed), None, "other KEM key");
        assert_eq!(unwrap_sender_key(&me, r, r, 42, &sealed), None, "other author");
        assert_eq!(unwrap_sender_key(&me, a, a, 42, &sealed), None, "other recipient");
        assert_eq!(unwrap_sender_key(&me, a, r, 43, &sealed), None, "other key id");
        let mut bad = sealed.clone();
        bad[100] ^= 1;
        assert_eq!(unwrap_sender_key(&me, a, r, 42, &bad), None, "tampered");
        // The prefix must be followed by exactly 32 bytes.
        let long = seal_prefixed(&me.public, &wrap_prefix(a, r, 42), &[5u8; 33]).unwrap();
        assert_eq!(unwrap_sender_key(&me, a, r, 42, &long), None, "33 key bytes");
    }

    #[test]
    fn skey_bodies_hold_at_most_eight_wraps() {
        let a = Identity::generate();
        let statiks: Vec<StaticKey> = (0..19).map(|_| StaticKey::generate()).collect();
        let recipients: Vec<(String, Vec<u8>)> =
            statiks.iter().enumerate().map(|(i, s)| (format!("{i:020}"), s.public.clone())).collect();
        let keys = SenderKeys::new();
        let bodies = keys.wrap(&a.peer_id, &recipients);
        assert_eq!(bodies.iter().map(|b| b["wraps"].as_object().unwrap().len()).collect::<Vec<_>>(), vec![8, 8, 3]);
        assert!(bodies.iter().all(|b| b["keyId"] == keys.key_id));
        for (i, s) in statiks.iter().enumerate() {
            let id = format!("{i:020}");
            let mut kr = SenderKeys::new();
            assert_eq!(bodies.iter().filter(|b| kr.receive(&id, s, &a.peer_id, b)).count(), 1);
            assert!(kr.has_key(&a.peer_id, keys.key_id));
        }
        // A full skey gossip frame stays far below the 64 KiB DataChannel limit.
        let body = bodies[0].to_string();
        assert!(body.len() * 4 / 3 + ID_PUB_B64_LEN + SIG_B64_LEN + 300 < 60 * 1024);
        assert!(keys.wrap(&a.peer_id, &[]).is_empty());
        assert!(keys.wrap(&a.peer_id, &[("x".repeat(20), b"junk".to_vec())]).is_empty());
    }

    #[test]
    fn routed_messages_are_bound_to_both_ids() {
        let target = StaticKey::generate();
        let (from, to) = ("aaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbb");
        let sealed = seal_routed(&target.public, from, to, br#"{"kind":"offer"}"#).unwrap();
        assert_eq!(open_routed(&target, from, to, &sealed).as_deref(), Some(&br#"{"kind":"offer"}"#[..]));
        assert!(open_routed(&target, to, to, &sealed).is_none(), "other sender");
        assert!(open_routed(&StaticKey::generate(), from, to, &sealed).is_none(), "other KEM key");
    }

    #[test]
    fn identities_and_signatures() {
        let id = Identity::generate();
        assert_eq!(id.peer_id.len(), 20);
        assert_eq!(b64u(&id.id_pub).len(), ID_PUB_B64_LEN);
        let sig = id.sign(b"x");
        assert_eq!(b64u(&sig).len(), SIG_B64_LEN);
        assert!(verify(&id.id_pub, &sig, b"x"));
        assert!(!verify(&id.id_pub, &sig, b"y"));
        assert!(!verify(&Identity::generate().id_pub, &sig, b"x"), "other identity");
        let mut bad = sig.clone();
        bad[50] ^= 1;
        assert!(!verify(&id.id_pub, &bad, b"x"), "flipped byte");
        assert!(!verify(&id.id_pub[1..], &sig, b"x"), "garbage key");
    }
}
