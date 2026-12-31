//! Where the main window was: kept between starts, and put back only when it can still be
//! seen (a display may be gone). In pixels of the screen, as the system gives them.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// The smallest window the interface is made for, in logical pixels.
pub const MIN_SIZE: (f64, f64) = (390.0, 480.0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Placement {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

/// The part of a display that windows can use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

fn overlap(a: i32, a_len: u32, b: i32, b_len: u32) -> i64 {
    let end = (i64::from(a) + i64::from(a_len)).min(i64::from(b) + i64::from(b_len));
    end - i64::from(a).max(i64::from(b))
}

impl Placement {
    pub fn load(path: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    }

    /// A place that cannot be kept is not worth an error message: the next start is centred.
    pub fn save(&self, path: &Path) {
        if let Some(folder) = path.parent() {
            let _ = std::fs::create_dir_all(folder);
        }
        if let Ok(text) = serde_json::to_vec(self) {
            let _ = std::fs::write(path, text);
        }
    }

    /// This place on one of `displays`: no larger than it, and with enough of its top edge on
    /// it to be taken with the mouse. `None` when no display shows it any more.
    pub fn on(self, displays: &[Area]) -> Option<Self> {
        if self.width < 200 || self.height < 200 {
            return None;
        }
        let area = displays.iter().find(|d| {
            let top = i64::from(self.y) - i64::from(d.y);
            overlap(self.x, self.width, d.x, d.width) >= 120 && (-16..=i64::from(d.height) - 60).contains(&top)
        })?;
        Some(Placement { width: self.width.min(area.width), height: self.height.min(area.height), ..self })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DISPLAY: Area = Area { x: 0, y: 0, width: 1920, height: 1040 };
    const LEFT: Area = Area { x: -1280, y: 0, width: 1280, height: 984 };

    fn at(x: i32, y: i32, width: u32, height: u32) -> Placement {
        Placement { x, y, width, height, maximized: false }
    }

    #[test]
    fn a_window_that_can_be_seen_stays_where_it_was() {
        for place in [at(100, 80, 1280, 800), at(-8, -8, 960, 1000), at(1700, 900, 1280, 800), at(-1200, 10, 800, 600)] {
            assert_eq!(place.on(&[DISPLAY, LEFT]), Some(place), "{place:?}");
        }
    }

    #[test]
    fn one_that_cannot_is_not_put_back() {
        for place in [at(-1200, 10, 800, 600), at(1850, 80, 1280, 800), at(100, 1030, 800, 600), at(100, -300, 800, 600), at(0, 0, 0, 0)] {
            assert_eq!(place.on(&[DISPLAY]), None, "{place:?}");
        }
        assert_eq!(at(0, 0, 800, 600).on(&[]), None);
    }

    #[test]
    fn it_is_never_larger_than_the_display() {
        assert_eq!(at(0, 0, 3000, 2000).on(&[DISPLAY]), Some(at(0, 0, 1920, 1040)));
    }

    #[test]
    fn it_survives_the_file_and_a_broken_file_is_nothing() {
        let dir = std::env::temp_dir().join(format!("gd-sup-window-{}", std::process::id()));
        let path = dir.join("nested/window.json");
        assert_eq!(Placement::load(&path), None);
        let place = Placement { maximized: true, ..at(-5, 6, 700, 800) };
        place.save(&path);
        assert_eq!(Placement::load(&path), Some(place));
        std::fs::write(&path, "{\"x\":1").unwrap();
        assert_eq!(Placement::load(&path), None);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
