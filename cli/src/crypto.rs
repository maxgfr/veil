//! Cryptography for protocol v2, byte-compatible with the web app.
//!
//! Every primitive comes from `pqbox` (suite `pqbox-max`): SHA-256, HKDF-SHA-256, HMAC-SHA-256,
//! XChaCha20-Poly1305, composite ML-DSA-87 + ECDSA P-384 signatures, ML-KEM-1024 + ECDH P-384
//! KEM and sealed boxes, and Argon2id key derivation for the passphrase.
//! Every derivation, label and byte layout follows the protocol v2 specification, so a CLI and
//! a browser in the same room derive the same topic, keys and SAS.

use anyhow::{anyhow, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand_core::UnwrapErr;
use unicode_normalization::UnicodeNormalization;

/// Version carried by the handshake hello, gossip frames and signaling envelopes.
pub const PROTOCOL_VERSION: u8 = 2;
/// Length of a base64url `pqbox-max` signing public key (2695 bytes).
pub const ID_PUB_B64_LEN: usize = 3594;
/// Length of a base64url `pqbox-max` composite signature (4729 bytes).
pub const SIG_B64_LEN: usize = 6306;
/// Argon2id cost: memory in KiB, passes, lanes.
pub const ARGON2_M_COST: u32 = 65_536;
pub const ARGON2_T_COST: u32 = 3;
pub const ARGON2_P_COST: u32 = 1;
const SALT: &[u8] = b"veil/v2";
const DAY_MS: u64 = 86_400_000;

/// The OS CSPRNG, as pqbox expects it.
pub fn rng() -> UnwrapErr<getrandom::SysRng> {
    UnwrapErr(getrandom::SysRng)
}

pub fn b64u(b: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(b)
}

pub fn from_b64u(s: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(s).map_err(|_| anyhow!("invalid base64url"))
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    pqbox::hash::sha256(data)
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("OS random number generator");
    b
}

/// HKDF-SHA-256 to `len` bytes.
pub fn hkdf(ikm: &[u8], salt: &[u8], info: &[u8], len: usize) -> Vec<u8> {
    pqbox::kdf::hkdf_sha256(ikm, salt, info, len).expect("valid HKDF length").to_vec()
}

pub fn hkdf32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    pqbox::kdf::hkdf_sha256_into(ikm, salt, &[info], &mut out).expect("valid HKDF length");
    out
}

pub fn hmac(key: &[u8], msg: &[u8]) -> [u8; 32] {
    pqbox::kdf::hmac_sha256(key, msg).expect("HMAC accepts any key length")
}

/// Argon2id v0x13 (m = 64 MiB, t = 3, p = 1) of the NFKC-normalized passphrase, 32 bytes, with
/// pqbox's key derivation from a password and a salt (at least 16 bytes).
pub fn argon2id(passphrase: &str, salt: &[u8]) -> [u8; 32] {
    let pass: String = passphrase.nfkc().collect();
    let params = pqbox::password::Params { m_cost: ARGON2_M_COST, t_cost: ARGON2_T_COST, p_cost: ARGON2_P_COST };
    let key = pqbox::password::derive_key(pass.as_bytes(), salt, params, 32).expect("valid Argon2id salt and costs");
    key.as_bytes().try_into().expect("32-byte derived key")
}

/// pqbox AEAD (XChaCha20-Poly1305): header (6) || nonce (24) || ciphertext || tag (16).
pub fn encrypt(key: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Vec<u8> {
    pqbox::aead::encrypt(pqbox::aead::Algorithm::XChaCha20Poly1305, key, plaintext, aad, &mut rng())
        .expect("32-byte AEAD key")
}

pub fn decrypt(key: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    let (header, _) =
        pqbox::format::expect(sealed, pqbox::format::Kind::AeadCiphertext).map_err(|_| anyhow!("decryption failed"))?;
    if header.suite != pqbox::aead::Algorithm::XChaCha20Poly1305 as u8 {
        return Err(anyhow!("decryption failed"));
    }
    pqbox::aead::decrypt(key, sealed, aad).map(|pt| pt.to_vec()).map_err(|_| anyhow!("decryption failed"))
}

pub fn utc_day(ms: u64) -> u64 {
    ms / DAY_MS
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn new_room_key() -> [u8; 32] {
    random()
}

const FILES_PREFIX: &str = "files/";

/// Accepts a full link, a "#fragment" or a bare key, for a call room (`<key>`) or a files room (`files/<key>`).
/// Apps and chats append junk to links (`?fbclid=…`, a closing "."): the key is the leading 43 characters.
pub fn parse_room_link(input: &str) -> Option<[u8; 32]> {
    let s = input.trim();
    let frag = s.rsplit('#').next().unwrap_or(s);
    let frag = frag.strip_prefix(FILES_PREFIX).unwrap_or(frag);
    let key = frag.get(..43)?;
    if !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') {
        return None;
    }
    from_b64u(key).ok()?.try_into().ok()
}

/// The share link; `files` opens the web app's files interface (no camera or microphone).
pub fn room_link(base: &str, key: &[u8; 32], files: bool) -> String {
    let prefix = if files { FILES_PREFIX } else { "" };
    format!("{}#{prefix}{}", base.split('#').next().unwrap_or(base), b64u(key))
}

/// Everything derived from the room key (and optional passphrase).
#[derive(Clone)]
pub struct RoomSecrets {
    master: Vec<u8>,
    pub sig_key: [u8; 32],
    pub sas_salt: [u8; 32],
    pub bind_key: [u8; 32],
}

impl RoomSecrets {
    /// master = key without a passphrase, else HKDF(key || Argon2id(passphrase, "veil/v2/passphrase" || key)).
    pub fn derive(key: &[u8; 32], passphrase: Option<&str>) -> Self {
        let master = match passphrase.filter(|p| !p.is_empty()) {
            None => key.to_vec(),
            Some(p) => {
                let mut salt = b"veil/v2/passphrase".to_vec();
                salt.extend_from_slice(key);
                let stretched = argon2id(p, &salt);
                let mut ikm = key.to_vec();
                ikm.extend_from_slice(&stretched);
                hkdf(&ikm, SALT, b"master", 32)
            }
        };
        Self {
            sig_key: hkdf32(&master, SALT, b"sig"),
            sas_salt: hkdf32(&master, SALT, b"sas"),
            bind_key: hkdf32(&master, SALT, b"bind"),
            master,
        }
    }

    pub fn topic(&self, day: u64) -> [u8; 32] {
        hkdf32(&self.master, SALT, format!("topic/{day}").as_bytes())
    }
}

/// "sha-256 ab:cd" → "sha-256 AB:CD".
pub fn normalize_fingerprint(fp: &str) -> String {
    let mut it = fp.split_whitespace();
    let alg = it.next().unwrap_or("").to_lowercase();
    let value = it.next().unwrap_or("").to_uppercase();
    format!("{alg} {value}")
}

pub fn sdp_fingerprint(sdp: &str) -> String {
    for line in sdp.lines() {
        if let Some(rest) = line.trim_end().strip_prefix("a=fingerprint:") {
            return normalize_fingerprint(rest);
        }
    }
    String::new()
}

/// Matrix's SAS emoji table, as in `src/crypto/sas.ts`.
pub const SAS_EMOJIS: [(&str, &str); 64] = [
    ("🐶", "Dog"),
    ("🐱", "Cat"),
    ("🦁", "Lion"),
    ("🐎", "Horse"),
    ("🦄", "Unicorn"),
    ("🐷", "Pig"),
    ("🐘", "Elephant"),
    ("🐰", "Rabbit"),
    ("🐼", "Panda"),
    ("🐓", "Rooster"),
    ("🐧", "Penguin"),
    ("🐢", "Turtle"),
    ("🐟", "Fish"),
    ("🐙", "Octopus"),
    ("🦋", "Butterfly"),
    ("🌷", "Flower"),
    ("🌳", "Tree"),
    ("🌵", "Cactus"),
    ("🍄", "Mushroom"),
    ("🌏", "Globe"),
    ("🌙", "Moon"),
    ("☁️", "Cloud"),
    ("🔥", "Fire"),
    ("🍌", "Banana"),
    ("🍎", "Apple"),
    ("🍓", "Strawberry"),
    ("🌽", "Corn"),
    ("🍕", "Pizza"),
    ("🎂", "Cake"),
    ("❤️", "Heart"),
    ("😀", "Smiley"),
    ("🤖", "Robot"),
    ("🎩", "Hat"),
    ("👓", "Glasses"),
    ("🔧", "Spanner"),
    ("🎅", "Santa"),
    ("👍", "Thumbs up"),
    ("☂️", "Umbrella"),
    ("⌛", "Hourglass"),
    ("⏰", "Clock"),
    ("🎁", "Gift"),
    ("💡", "Light bulb"),
    ("📕", "Book"),
    ("✏️", "Pencil"),
    ("📎", "Paperclip"),
    ("✂️", "Scissors"),
    ("🔒", "Lock"),
    ("🔑", "Key"),
    ("🔨", "Hammer"),
    ("☎️", "Telephone"),
    ("🏁", "Flag"),
    ("🚂", "Train"),
    ("🚲", "Bicycle"),
    ("✈️", "Aeroplane"),
    ("🚀", "Rocket"),
    ("🏆", "Trophy"),
    ("⚽", "Ball"),
    ("🎸", "Guitar"),
    ("🎺", "Trumpet"),
    ("🔔", "Bell"),
    ("⚓", "Anchor"),
    ("🎧", "Headphones"),
    ("📁", "Folder"),
    ("📌", "Pin"),
];

pub struct SasParty<'a> {
    pub peer_id: &'a str,
    /// The party's serialized pqbox signing public key.
    pub id_pub: &'a [u8],
    pub fingerprint: &'a str,
    /// The party's SAS nonce, committed to in its handshake hello before the other one was revealed.
    pub nonce: &'a [u8],
}

/// Commitment to a SAS nonce: SHA-256("veil/sas-commit/v2" || nonce).
pub fn sas_commit(nonce: &[u8]) -> [u8; 32] {
    let mut data = b"veil/sas-commit/v2".to_vec();
    data.extend_from_slice(nonce);
    sha256(&data)
}

/// Four emojis from HMAC(sasSalt, "veil/sas/v3" || idPubs || fingerprints || nonces), lo party first.
pub fn compute_sas(sas_salt: &[u8], a: &SasParty<'_>, b: &SasParty<'_>) -> Vec<(&'static str, &'static str)> {
    let (lo, hi) = if a.peer_id < b.peer_id { (a, b) } else { (b, a) };
    let mut msg = b"veil/sas/v3".to_vec();
    msg.extend_from_slice(lo.id_pub);
    msg.extend_from_slice(hi.id_pub);
    msg.extend_from_slice(
        format!("{}|{}", normalize_fingerprint(lo.fingerprint), normalize_fingerprint(hi.fingerprint)).as_bytes(),
    );
    msg.extend_from_slice(lo.nonce);
    msg.extend_from_slice(hi.nonce);
    let tag = hmac(sas_salt, &msg);
    let bits = ((tag[0] as u32) << 16) | ((tag[1] as u32) << 8) | tag[2] as u32;
    [18, 12, 6, 0].iter().map(|s| SAS_EMOJIS[((bits >> s) & 63) as usize]).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hkdf_rfc5869_case1() {
        let okm = hkdf(
            &[0x0b; 22],
            &hex::decode("000102030405060708090a0b0c").unwrap(),
            &hex::decode("f0f1f2f3f4f5f6f7f8f9").unwrap(),
            42,
        );
        assert_eq!(
            hex::encode(okm),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
    }

    #[test]
    fn hmac_rfc4231_case2() {
        assert_eq!(
            hex::encode(hmac(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn sha256_fips180_abc() {
        assert_eq!(hex::encode(sha256(b"abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn passphrase_derivation_is_deterministic_and_bound_to_its_inputs() {
        let key = [3u8; 32];
        let plain = RoomSecrets::derive(&key, None);
        assert_eq!(plain.master, key.to_vec());
        // An empty passphrase is no passphrase.
        assert_eq!(RoomSecrets::derive(&key, Some("")).bind_key, plain.bind_key);
        let a = RoomSecrets::derive(&key, Some("correct horse"));
        let again = RoomSecrets::derive(&key, Some("correct horse"));
        assert_eq!(a.master, again.master);
        assert_eq!((a.sig_key, a.sas_salt, a.bind_key), (again.sig_key, again.sas_salt, again.bind_key));
        assert_ne!(a.master, plain.master);
        assert_ne!(a.master, RoomSecrets::derive(&key, Some("correct horsf")).master, "other passphrase");
        assert_ne!(a.master, RoomSecrets::derive(&[4u8; 32], Some("correct horse")).master, "other room key");
        // NFKC: the ligature "ﬁ" and "fi" are the same passphrase.
        assert_eq!(argon2id("\u{FB01}x", b"saltsaltsaltsalt"), argon2id("fix", b"saltsaltsaltsalt"));
        assert_ne!(argon2id("a", b"saltsaltsaltsalt"), argon2id("b", b"saltsaltsaltsalt"));
    }

    #[test]
    fn argon2id_matches_fixed_vectors() {
        // Argon2id v0x13, m = 64 MiB, t = 3, p = 1, 32 bytes, with the room's salt
        // "veil/v2/passphrase" || key. The web app pins the same bytes (src/crypto/pq.test.ts).
        let mut salt = b"veil/v2/passphrase".to_vec();
        salt.extend(0u8..32);
        assert_eq!(
            hex::encode(argon2id("correct horse", &salt)),
            "57c3376efc3f66511228d02adc32bc72ae49874b02c391bdda69a6e1096599b2"
        );
        // NFKC: U+FB01 becomes "fi" and "e" + U+0301 becomes U+00E9.
        let nfkc = "74c1752d356dbafc0f815193b4c4399a8a459998865ffc45e806be995d5cc96f";
        assert_eq!(hex::encode(argon2id("\u{FB01}x cafe\u{301}", &salt)), nfkc);
        assert_eq!(hex::encode(argon2id("fix caf\u{E9}", &salt)), nfkc);
    }

    #[test]
    fn room_secrets_are_distinct() {
        let s = RoomSecrets::derive(&[9u8; 32], None);
        assert_ne!(s.sig_key, s.sas_salt);
        assert_ne!(s.sig_key, s.bind_key);
        assert_ne!(s.topic(1), s.topic(2));
    }

    #[test]
    fn aead_round_trip_tamper_and_wrong_key() {
        let key: [u8; 32] = random();
        let sealed = encrypt(&key, b"hello", b"aad");
        assert_eq!(sealed.len(), 5 + 46, "pqbox AEAD overhead");
        assert_eq!(&sealed[..3], b"PQB");
        assert_eq!(decrypt(&key, &sealed, b"aad").unwrap(), b"hello");
        let other =
            pqbox::aead::encrypt(pqbox::aead::Algorithm::Aes256Gcm, &key, b"hello", b"aad", &mut rng()).unwrap();
        assert!(decrypt(&key, &other, b"aad").is_err(), "only XChaCha20-Poly1305");
        assert!(decrypt(&key, &sealed, b"other").is_err(), "aad");
        assert!(decrypt(&random(), &sealed, b"aad").is_err(), "wrong key");
        for i in [0, 5, 20, sealed.len() - 1] {
            let mut bad = sealed.clone();
            bad[i] ^= 1;
            assert!(decrypt(&key, &bad, b"aad").is_err(), "flipped byte {i}");
        }
        assert!(decrypt(&key, &sealed[..sealed.len() - 1], b"aad").is_err(), "truncated");
    }

    #[test]
    fn base64_is_canonical_only() {
        let s = b64u(&[0xab; 64]);
        assert_eq!(from_b64u(&s).unwrap(), vec![0xab; 64]);
        // Same bytes, different unused trailing bits: must not decode (gossip de-duplication relies on it).
        let mut tweaked = s.clone().into_bytes();
        let last = tweaked.last_mut().unwrap();
        *last = if *last == b'A' { b'B' } else { *last ^ 1 };
        assert!(from_b64u(std::str::from_utf8(&tweaked).unwrap()).is_err());
    }

    #[test]
    fn links() {
        let key = new_room_key();
        let link = room_link("https://veil.maxgfr.fr/", &key, false);
        assert_eq!(parse_room_link(&link), Some(key));
        let files = room_link("https://veil.maxgfr.fr/", &key, true);
        assert_eq!(files, format!("https://veil.maxgfr.fr/#files/{}", b64u(&key)));
        assert_eq!(parse_room_link(&files), Some(key));
        // Links made at the old address still open their room.
        let old = room_link("https://maxgfr.github.io/veil/", &key, true);
        assert_eq!(parse_room_link(&old), Some(key));
        assert_eq!(parse_room_link(&format!("#other/{}", b64u(&key))), None);
        assert_eq!(parse_room_link("https://veil.maxgfr.fr/"), None);
        assert_eq!(parse_room_link(&format!("#{}", &b64u(&key)[..42])), None);
    }

    #[test]
    fn links_with_trailing_junk() {
        let key = new_room_key();
        let link = room_link("https://veil.maxgfr.fr/", &key, false);
        assert_eq!(parse_room_link(&format!("{link}?fbclid=x")), Some(key));
        assert_eq!(parse_room_link(&format!("{link}&utm_source=chat")), Some(key));
        assert_eq!(parse_room_link(&format!("{link}.")), Some(key));
        let files = room_link("https://veil.maxgfr.fr/", &key, true);
        assert_eq!(parse_room_link(&format!("{files}?fbclid=x")), Some(key));
        assert_eq!(parse_room_link(&format!("#{}!", &b64u(&key)[..42])), None);
    }

    #[test]
    fn fingerprints() {
        assert_eq!(normalize_fingerprint(" SHA-256 ab:cd "), "sha-256 AB:CD");
        assert_eq!(sdp_fingerprint("v=0\r\na=fingerprint:sha-256 aa:bb\r\n"), "sha-256 AA:BB");
    }

    #[test]
    fn sas_is_symmetric_and_bound_to_the_nonces() {
        let (na, nb) = ([1u8; 32], [2u8; 32]);
        let a = SasParty { peer_id: "aaaa", id_pub: b"A", fingerprint: "sha-256 aa", nonce: &na };
        let b = SasParty { peer_id: "bbbb", id_pub: b"B", fingerprint: "sha-256 bb", nonce: &nb };
        let salt = [7u8; 32];
        assert_eq!(compute_sas(&salt, &a, &b), compute_sas(&salt, &b, &a));
        assert_eq!(compute_sas(&salt, &a, &b).len(), 4);
        let other = [3u8; 32];
        let b2 = SasParty { nonce: &other, ..b };
        let differs = (0..8u8).any(|i| {
            let s = [i; 32];
            compute_sas(&s, &a, &b) != compute_sas(&s, &a, &b2)
        });
        assert!(differs);
        assert_ne!(sas_commit(&na), sas_commit(&nb));
    }
}

#[cfg(test)]
mod interop {
    //! Vectors produced by the web app (`bun scripts/vectors.ts`), protocol v2.
    use super::*;
    use crate::envelope::{Opener, MAX_AGE_MS};
    use crate::identity::{unwrap_sender_key, StaticKey};
    use crate::peer::{chan_key, session_secret, SecureChannel};
    use crate::room::verify_gossip;
    use serde_json::Value;

    fn vectors() -> Value {
        serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors.json"))).unwrap()
    }

    fn h(v: &Value) -> Vec<u8> {
        hex::decode(v.as_str().unwrap_or_else(|| panic!("hex string expected, got {v}"))).unwrap()
    }

    fn s(v: &Value) -> &str {
        v.as_str().unwrap_or_else(|| panic!("string expected, got {v}"))
    }

    #[test]
    fn room_derivation_matches_the_web_app() {
        let v = vectors();
        let key: [u8; 32] = h(&v["key"]).try_into().unwrap();
        let day = v["day"].as_u64().unwrap();
        for (secrets, expected) in [
            (RoomSecrets::derive(&key, None), &v["plain"]),
            (RoomSecrets::derive(&key, v["passphrase"].as_str()), &v["withPassphrase"]),
        ] {
            assert_eq!(hex::encode(secrets.topic(day)), s(&expected["topic"]), "topic");
            assert_eq!(hex::encode(secrets.sas_salt), s(&expected["sasSalt"]), "sasSalt");
            assert_eq!(hex::encode(secrets.bind_key), s(&expected["bindKey"]), "bindKey");
            assert_eq!(hex::encode(secrets.sig_key), s(&expected["sigKey"]), "sigKey");
        }
    }

    #[test]
    fn opens_an_envelope_sealed_by_the_web_app() {
        let v = vectors();
        let key: [u8; 32] = h(&v["key"]).try_into().unwrap();
        let secrets = RoomSecrets::derive(&key, None);
        let topic = secrets.topic(v["day"].as_u64().unwrap());
        let e = &v["envelope"];
        let msg = Opener::default()
            .open(&secrets.sig_key, s(&e["wire"]), &topic, MAX_AGE_MS, e["ts"].as_u64().unwrap())
            .expect("opens");
        assert_eq!(msg.v, PROTOCOL_VERSION);
        assert_eq!(msg.from, s(&e["from"]));
        assert_eq!(msg.to.as_deref(), e["to"].as_str());
        assert_eq!(msg.sdp.as_deref(), e["sdp"].as_str());
        assert_eq!(msg.session.as_deref(), e["session"].as_str());
        assert_eq!(msg.kind, "offer");
        // Another room's key does not open it.
        let other = RoomSecrets::derive(&[0x55; 32], None);
        assert!(Opener::default()
            .open(&other.sig_key, s(&e["wire"]), &topic, MAX_AGE_MS, e["ts"].as_u64().unwrap())
            .is_none());
    }

    #[test]
    fn sas_matches_the_web_app() {
        let v = vectors();
        let sv = &v["sas"];
        let (ia, ib) = (h(&sv["a"]["idPub"]), h(&sv["b"]["idPub"]));
        let (na, nb) = (h(&sv["a"]["nonce"]), h(&sv["b"]["nonce"]));
        assert_eq!(hex::encode(sas_commit(&na)), s(&sv["commitA"]));
        let a = SasParty {
            peer_id: s(&sv["a"]["peerId"]),
            id_pub: &ia,
            fingerprint: s(&sv["a"]["fingerprint"]),
            nonce: &na,
        };
        let b = SasParty {
            peer_id: s(&sv["b"]["peerId"]),
            id_pub: &ib,
            fingerprint: s(&sv["b"]["fingerprint"]),
            nonce: &nb,
        };
        let names: Vec<&str> = compute_sas(&h(&sv["salt"]), &a, &b).iter().map(|(_, n)| *n).collect();
        let expected: Vec<&str> = sv["names"].as_array().unwrap().iter().map(s).collect();
        assert_eq!(names, expected);
    }

    #[test]
    fn session_secret_matches_the_web_app() {
        let v = vectors();
        let sv = &v["session"];
        let (lo, hi) = (&sv["lo"], &sv["hi"]);
        assert!(s(&lo["peerId"]) < s(&hi["peerId"]), "lo has the smaller peer id");
        // The vector's objects are genuine pqbox-max objects.
        pqbox::kem::PublicKey::from_bytes(&h(&lo["kemPub"])).expect("lo kemPub");
        pqbox::kem::PublicKey::from_bytes(&h(&hi["kemPub"])).expect("hi kemPub");
        pqbox::kem::Ciphertext::from_bytes(&h(&lo["ct"])).expect("lo ct");
        pqbox::kem::Ciphertext::from_bytes(&h(&hi["ct"])).expect("hi ct");
        let bind: [u8; 32] = h(&sv["bindKey"]).try_into().unwrap();
        let secret = session_secret(
            &bind,
            &h(&lo["kemPub"]),
            &h(&hi["kemPub"]),
            &h(&lo["ct"]),
            &h(&hi["ct"]),
            &h(&lo["ss"]),
            &h(&hi["ss"]),
            s(&lo["fingerprint"]),
            s(&hi["fingerprint"]),
        );
        assert_eq!(hex::encode(secret), s(&sv["secret"]), "session secret");
        let label = s(&sv["chan"]["label"]);
        assert_eq!(label, "ctrl");
        let key = chan_key(&secret, label, s(&lo["peerId"]), s(&hi["peerId"]));
        assert_eq!(hex::encode(key), s(&sv["chan"]["key"]), "channel key");
    }

    #[test]
    fn opens_a_sender_key_wrapped_by_the_web_app() {
        let v = vectors();
        let w = &v["skwrap"];
        let statik = StaticKey::from_secret_bytes(&h(&w["kemSecretKey"])).expect("kemSecretKey parses");
        let key_id = u32::try_from(w["keyId"].as_u64().unwrap()).unwrap();
        let (author, recipient) = (s(&w["author"]), s(&w["recipient"]));
        let sealed = h(&w["sealed"]);
        let raw = unwrap_sender_key(&statik, author, recipient, key_id, &sealed).expect("opens");
        assert_eq!(hex::encode(raw), s(&w["raw"]));
        // Bound to the author, the recipient, the key id and our KEM key.
        assert!(unwrap_sender_key(&statik, recipient, author, key_id, &sealed).is_none());
        assert!(unwrap_sender_key(&statik, author, recipient, key_id ^ 1, &sealed).is_none());
        assert!(unwrap_sender_key(&StaticKey::generate(), author, recipient, key_id, &sealed).is_none());
    }

    #[test]
    fn verifies_a_gossip_frame_signed_by_the_web_app() {
        let v = vectors();
        let frame = &v["gossip"]["frame"];
        let ts = frame["ts"].as_u64().unwrap();
        let g = verify_gossip(frame, ts).expect("verifies");
        assert_eq!(g.kind, "data");
        assert_eq!(g.author, s(&frame["author"]));
        let mut tampered = frame.clone();
        tampered["seq"] = serde_json::json!(frame["seq"].as_u64().unwrap() + 1);
        assert!(verify_gossip(&tampered, ts).is_none(), "tampered seq");
    }

    #[test]
    fn decrypts_a_secure_channel_message_from_the_web_app() {
        let v = vectors();
        let c = &v["channel"];
        let key: [u8; 32] = h(&c["key"]).try_into().unwrap();
        let message = h(&c["message"]);
        assert_eq!(u64::from_be_bytes(message[..8].try_into().unwrap()), c["counter"].as_u64().unwrap());
        let mut chan = SecureChannel::new(&[0u8; 32], &key);
        assert_eq!(hex::encode(chan.decrypt(&message).expect("decrypts")), s(&c["plaintext"]));
        let mut bad = message.clone();
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert!(SecureChannel::new(&[0u8; 32], &key).decrypt(&bad).is_err(), "tampered");
    }
}
