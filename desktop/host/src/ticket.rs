//! Tickets for the terminal websocket: random, valid for 60 seconds, usable once, and only
//! from the origins they were issued for. The server gets one over the control channel for a
//! page that already passed its access checks; the page presents it on `/attach`.

use std::collections::HashMap;
use std::io;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::auth;

pub const TTL: Duration = Duration::from_secs(60);
/// More outstanding tickets than this and the oldest are refused service: nothing legitimate
/// asks for thousands a minute.
const MAX_OUTSTANDING: usize = 4096;

struct Ticket {
    expires: Instant,
    origins: Vec<String>,
}

#[derive(Default)]
pub struct Tickets {
    map: Mutex<HashMap<String, Ticket>>,
}

impl Tickets {
    pub fn issue(&self, origins: Vec<String>) -> io::Result<String> {
        self.issue_at(origins, Instant::now())
    }

    fn issue_at(&self, origins: Vec<String>, now: Instant) -> io::Result<String> {
        let ticket = auth::random_hex(24)?;
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, t| t.expires > now);
        if map.len() >= MAX_OUTSTANDING {
            return Err(io::Error::other("too many tickets outstanding"));
        }
        map.insert(ticket.clone(), Ticket { expires: now + TTL, origins });
        Ok(ticket)
    }

    /// True when the ticket exists, has not expired and was issued for `origin`. The ticket
    /// is spent whatever the answer.
    pub fn redeem(&self, ticket: &str, origin: Option<&str>) -> bool {
        self.redeem_at(ticket, origin, Instant::now())
    }

    fn redeem_at(&self, ticket: &str, origin: Option<&str>, now: Instant) -> bool {
        let found = self.map.lock().unwrap_or_else(|e| e.into_inner()).remove(ticket);
        match (found, origin) {
            (Some(t), Some(origin)) => t.expires > now && t.origins.iter().any(|o| o == origin),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "http://127.0.0.1:8080";

    #[test]
    fn a_ticket_works_once() {
        let tickets = Tickets::default();
        let t = tickets.issue(vec![ORIGIN.into()]).unwrap();
        assert_eq!(t.len(), 48);
        assert!(tickets.redeem(&t, Some(ORIGIN)));
        assert!(!tickets.redeem(&t, Some(ORIGIN)));
        assert!(!tickets.redeem("never issued", Some(ORIGIN)));
    }

    #[test]
    fn a_foreign_or_missing_origin_spends_the_ticket() {
        let tickets = Tickets::default();
        let t = tickets.issue(vec![ORIGIN.into(), "tauri://localhost".into()]).unwrap();
        assert!(!tickets.redeem(&t, Some("http://evil.example")));
        assert!(!tickets.redeem(&t, Some(ORIGIN)));
        let t = tickets.issue(vec![ORIGIN.into()]).unwrap();
        assert!(!tickets.redeem(&t, None));
        let t = tickets.issue(vec![ORIGIN.into(), "tauri://localhost".into()]).unwrap();
        assert!(tickets.redeem(&t, Some("tauri://localhost")));
    }

    #[test]
    fn a_ticket_expires() {
        let tickets = Tickets::default();
        let start = Instant::now();
        let t = tickets.issue_at(vec![ORIGIN.into()], start).unwrap();
        assert!(!tickets.redeem_at(&t, Some(ORIGIN), start + TTL));
        let t = tickets.issue_at(vec![ORIGIN.into()], start).unwrap();
        assert!(tickets.redeem_at(&t, Some(ORIGIN), start + TTL - Duration::from_secs(1)));
        // Expired tickets are forgotten when the next one is issued.
        tickets.issue_at(vec![], start).unwrap();
        tickets.issue_at(vec![], start + TTL).unwrap();
        assert_eq!(tickets.map.lock().unwrap().len(), 1);
    }
}
