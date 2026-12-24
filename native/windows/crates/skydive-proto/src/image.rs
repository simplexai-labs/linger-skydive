use crate::{Frame, Result};
use jpeg_encoder::{ColorType, Encoder};

pub struct Encoded {
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub tiles: u32,
}
fn tiles(w: u32, h: u32) -> u32 {
    w.div_ceil(32) * h.div_ceil(32)
}

impl Frame {
    pub fn validate(&self) -> Result<()> {
        if self.width == 0
            || self.height == 0
            || self.width > 16384
            || self.height > 16384
            || self.width as usize * self.height as usize * 3 != self.rgb.len()
            || self.rect[2] <= 0
            || self.rect[3] <= 0
            || self.pid == 0
            || self.focus.is_empty()
            || self.app_id.trim().is_empty()
            || !self.scale.is_finite()
            || self.scale <= 0.0
        {
            return Err("stale_display_frame");
        }
        if self
            .elements
            .iter()
            .any(|el| el["role"] == "AXSecureTextField" || el["is_secure"] == true)
        {
            return Err("secure_input");
        }
        Ok(())
    }

    pub fn same_display(&self, other: &Frame) -> bool {
        self.display_id == other.display_id
            && self.rect == other.rect
            && self.width == other.width
            && self.height == other.height
            && self.scale == other.scale
    }
    pub fn matches(&self, other: &Frame) -> bool {
        self.same_display(other)
            && self.focus == other.focus
            && self.pid == other.pid
            && self.app_id == other.app_id
    }

    fn pixel(&self, x: f64, y: f64) -> Result<(usize, usize)> {
        let u = (x - self.rect[0] as f64) / self.rect[2] as f64;
        let v = (y - self.rect[1] as f64) / self.rect[3] as f64;
        if !(0.0..1.0).contains(&u) || !(0.0..1.0).contains(&v) {
            return Err("stale_display_frame");
        }
        Ok((
            (u * self.width as f64) as usize,
            (v * self.height as f64) as usize,
        ))
    }

    pub fn verify_point(&self, new: &Frame, x: f64, y: f64) -> Result<()> {
        if !self.matches(new) {
            return Err("stale_display_frame");
        }
        let (cx, cy) = self.pixel(x, y)?;
        let mut total = 0usize;
        let mut count = 0;
        for row in cy.saturating_sub(18)..(cy + 18).min(self.height as usize) {
            for col in cx.saturating_sub(32)..(cx + 32).min(self.width as usize) {
                let i = (row * self.width as usize + col) * 3;
                for n in i..i + 3 {
                    total += self.rgb[n].abs_diff(new.rgb[n]) as usize;
                    count += 1
                }
            }
        }
        if total >= 12 * count {
            Err("stale_display_frame")
        } else {
            Ok(())
        }
    }

    pub fn encode(&self, roi: Option<[f64; 4]>, inspect: bool) -> Result<Encoded> {
        self.validate()?;
        let (left, top, w, h) = if let Some([x, y, w, h]) = roi {
            let (l, t) = self.pixel(x, y)?;
            if w <= 0.
                || h <= 0.
                || x + w > self.rect[0] as f64 + self.rect[2] as f64
                || y + h > self.rect[1] as f64 + self.rect[3] as f64
            {
                return Err("invalid_roi");
            }
            (
                l,
                t,
                ((w * self.width as f64 / self.rect[2] as f64).ceil() as u32)
                    .min(self.width - l as u32),
                ((h * self.height as f64 / self.rect[3] as f64).ceil() as u32)
                    .min(self.height - t as u32),
            )
        } else {
            (0, 0, self.width, self.height)
        };
        let budget = if inspect { 2048 } else { 768 };
        let (mut width, mut height) = (w, h);
        while tiles(width, height) > budget {
            width = (width * 97 / 100).max(1);
            height = (height * 97 / 100).max(1);
        }
        let mut rgb = Vec::with_capacity((width * height * 3) as usize);
        for row in 0..height {
            let base = (top + (row * h / height) as usize) * self.width as usize + left;
            for col in 0..width {
                let idx = (base + (col * w / width) as usize) * 3;
                rgb.extend_from_slice(&self.rgb[idx..idx + 3]);
            }
        }
        let mut jpeg = Vec::new();
        Encoder::new(&mut jpeg, 82)
            .encode(&rgb, width as u16, height as u16, ColorType::Rgb)
            .map_err(|_| "jpeg_failed")?;
        if jpeg.len() > 8 * 1024 * 1024 {
            return Err("jpeg_too_large");
        }
        Ok(Encoded {
            jpeg,
            width,
            height,
            tiles: tiles(width, height),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn frame() -> Frame {
        Frame {
            rgb: vec![0; 3840 * 2160 * 3],
            width: 3840,
            height: 2160,
            rect: [-2560, 0, 2560, 1440],
            scale: 1.5,
            display_id: 1,
            cursor: [0, 0],
            pid: 10,
            app_id: "fixture".into(),
            focus: "1".into(),
            elements: vec![],
            truncated: false,
        }
    }
    #[test]
    fn budgets_and_negative_origin() {
        let f = frame();
        assert_eq!(f.pixel(-1280., 720.).unwrap(), (1920, 1080));
        assert!(f.encode(None, false).unwrap().tiles <= 768);
        assert!(f.encode(None, true).unwrap().tiles <= 2048);
        assert_eq!(
            f.encode(Some([-2560., 0., 100., 50.]), true).unwrap().width,
            150
        );
        assert!(f.encode(Some([-10., 0., 100., 50.]), true).is_err());
    }
    #[test]
    fn stale_target() {
        let f = frame();
        let mut g = frame();
        assert!(f.verify_point(&g, -1., 0.).is_ok());
        assert!(f.verify_point(&g, 0., 0.).is_err());
        g.rgb.fill(12);
        assert!(f.verify_point(&g, -1., 0.).is_err());
    }
}
