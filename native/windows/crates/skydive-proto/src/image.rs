use crate::{Frame, Result};
use jpeg_encoder::{ColorType, Encoder};

pub const LUMA_GRID_COLS: usize = 64;
pub const LUMA_GRID_ROWS: usize = 36;
pub const LUMA_GRID_BYTES: usize = LUMA_GRID_COLS * LUMA_GRID_ROWS;

pub struct Encoded {
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub tiles: u32,
    pub luma_grid_64x36_b64: String,
}

fn tiles(w: u32, h: u32) -> u32 {
    w.div_ceil(32) * h.div_ceil(32)
}

#[derive(Clone, Copy)]
struct BoxSpan {
    first: usize,
    last: usize,
    w_first: u32,
    w_last: u32,
    total_w: u64,
}

#[inline]
fn build_box_spans(src_len: usize, dst_len: usize) -> Vec<BoxSpan> {
    const FP: u64 = 256;
    let mut spans = Vec::with_capacity(dst_len);
    for d in 0..dst_len {
        let p0 = (d as u64 * src_len as u64 * FP) / dst_len as u64;
        let p1 = ((d as u64 + 1) * src_len as u64 * FP) / dst_len as u64;
        let first = (p0 / FP) as usize;
        let last = ((p1 - 1) / FP) as usize;
        let (w_first, w_last) = if first == last {
            ((p1 - p0) as u32, 0)
        } else {
            (
                (FP - (p0 % FP)) as u32,
                (p1 - (last as u64) * FP) as u32,
            )
        };
        spans.push(BoxSpan {
            first,
            last,
            w_first,
            w_last,
            total_w: p1 - p0,
        });
    }
    spans
}

/// Fixed-point integer area/box resampler preserving 1-2px UI strokes and small icons
/// when downscaling high-DPI desktops (e.g. 4K -> 768 tiles) without floating-point work.
pub fn downsample_rgb_box_fixed(
    src: &[u8],
    src_stride_px: usize,
    left: usize,
    top: usize,
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(dst_w * dst_h * 3);
    if dst_w == 0 || dst_h == 0 || src_w == 0 || src_h == 0 {
        return out;
    }
    if dst_w == src_w && dst_h == src_h {
        let row_bytes = dst_w * 3;
        for row in 0..dst_h {
            let start = ((top + row) * src_stride_px + left) * 3;
            out.extend_from_slice(&src[start..start + row_bytes]);
        }
        return out;
    }

    let x_spans = build_box_spans(src_w, dst_w);
    let y_spans = build_box_spans(src_h, dst_h);

    let mut h_line = vec![0u32; dst_w * 3];
    let mut cached_sy: Option<usize> = None;
    let mut row_acc = vec![0u64; dst_w * 3];

    for y_span in y_spans {
        row_acc.fill(0);
        for sy in y_span.first..=y_span.last {
            let wy = if y_span.first == y_span.last {
                y_span.w_first as u64
            } else if sy == y_span.first {
                y_span.w_first as u64
            } else if sy == y_span.last {
                y_span.w_last as u64
            } else {
                256
            };

            if cached_sy != Some(sy) {
                let row_px = (top + sy) * src_stride_px + left;
                for (dx, x_span) in x_spans.iter().enumerate() {
                    let base = (row_px + x_span.first) * 3;
                    let wf = x_span.w_first;
                    let mut r = src[base] as u32 * wf;
                    let mut g = src[base + 1] as u32 * wf;
                    let mut b = src[base + 2] as u32 * wf;
                    if x_span.last > x_span.first {
                        for sx in (x_span.first + 1)..x_span.last {
                            let idx = (row_px + sx) * 3;
                            r += (src[idx] as u32) << 8;
                            g += (src[idx + 1] as u32) << 8;
                            b += (src[idx + 2] as u32) << 8;
                        }
                        let wl = x_span.w_last;
                        let idx_last = (row_px + x_span.last) * 3;
                        r += src[idx_last] as u32 * wl;
                        g += src[idx_last + 1] as u32 * wl;
                        b += src[idx_last + 2] as u32 * wl;
                    }
                    let h_idx = dx * 3;
                    h_line[h_idx] = r;
                    h_line[h_idx + 1] = g;
                    h_line[h_idx + 2] = b;
                }
                cached_sy = Some(sy);
            }

            for i in 0..(dst_w * 3) {
                row_acc[i] += h_line[i] as u64 * wy;
            }
        }

        for (dx, x_span) in x_spans.iter().enumerate() {
            let total_w = x_span.total_w * y_span.total_w;
            let half = total_w / 2;
            let acc_idx = dx * 3;
            out.push(((row_acc[acc_idx] + half) / total_w).min(255) as u8);
            out.push(((row_acc[acc_idx + 1] + half) / total_w).min(255) as u8);
            out.push(((row_acc[acc_idx + 2] + half) / total_w).min(255) as u8);
        }
    }

    out
}

const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(B64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(B64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(B64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        out.push('=');
    }
    out
}

pub fn compute_luma_grid_64x36_b64(rgb: &[u8], width: u32, height: u32) -> String {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || rgb.len() < w * h * 3 {
        return String::new();
    }
    let mut grid = [0u8; LUMA_GRID_BYTES];
    for gy in 0..LUMA_GRID_ROWS {
        let sy = ((gy * 2 + 1) * h / (LUMA_GRID_ROWS * 2)).min(h - 1);
        let row_base = sy * w;
        for gx in 0..LUMA_GRID_COLS {
            let sx = ((gx * 2 + 1) * w / (LUMA_GRID_COLS * 2)).min(w - 1);
            let idx = (row_base + sx) * 3;
            let r = rgb[idx] as u32;
            let g = rgb[idx + 1] as u32;
            let b = rgb[idx + 2] as u32;
            grid[gy * LUMA_GRID_COLS + gx] = ((77 * r + 150 * g + 29 * b + 128) >> 8) as u8;
        }
    }
    encode_base64(&grid)
}

/// Blacks out `[left, top, right, bottom]` desktop rectangles (expanded by `pad` pixels)
/// directly in the packed RGB buffer before JPEG encoding so password fields never leak a single pixel.
pub fn mask_rgb_rects(
    rgb: &mut [u8],
    width: u32,
    height: u32,
    screen_rect: [i32; 4],
    rects_ltrb: &[[i32; 4]],
    pad: i32,
) {
    let w = width as usize;
    let h = height as usize;
    let [sx, sy, sw, sh] = screen_rect;
    if w == 0 || h == 0 || sw <= 0 || sh <= 0 || rgb.len() < w * h * 3 {
        return;
    }
    for &[left, top, right, bottom] in rects_ltrb {
        if right <= left || bottom <= top {
            continue;
        }
        let ml = left.saturating_sub(pad).max(sx);
        let mt = top.saturating_sub(pad).max(sy);
        let mr = right.saturating_add(pad).min(sx.saturating_add(sw));
        let mb = bottom.saturating_add(pad).min(sy.saturating_add(sh));
        if mr <= ml || mb <= mt {
            continue;
        }
        let px0 = (((ml - sx) as i64 * w as i64) / sw as i64).clamp(0, w as i64) as usize;
        let py0 = (((mt - sy) as i64 * h as i64) / sh as i64).clamp(0, h as i64) as usize;
        let px1 = (((mr - sx) as i64 * w as i64 + sw as i64 - 1) / sw as i64)
            .clamp(0, w as i64) as usize;
        let py1 = (((mb - sy) as i64 * h as i64 + sh as i64 - 1) / sh as i64)
            .clamp(0, h as i64) as usize;
        if px1 <= px0 || py1 <= py0 {
            continue;
        }
        let span = (px1 - px0) * 3;
        for row in py0..py1 {
            let start = (row * w + px0) * 3;
            rgb[start..start + span].fill(0);
        }
    }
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
        if !self.same_display(new) {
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
        let budget = if inspect { 2048 } else { 1024 };
        let (mut width, mut height) = (w, h);
        while tiles(width, height) > budget {
            width = (width * 97 / 100).max(1);
            height = (height * 97 / 100).max(1);
        }
        let rgb = downsample_rgb_box_fixed(
            &self.rgb,
            self.width as usize,
            left,
            top,
            w as usize,
            h as usize,
            width as usize,
            height as usize,
        );
        let luma_grid_64x36_b64 = if roi.is_none() {
            compute_luma_grid_64x36_b64(&rgb, width, height)
        } else {
            String::new()
        };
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
            luma_grid_64x36_b64,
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
            window_id: None,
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
        let enc = f.encode(None, false).unwrap();
        assert!(enc.tiles <= 1024);
        assert_eq!(enc.luma_grid_64x36_b64.len(), 3072);
        assert!(f.encode(None, true).unwrap().tiles <= 2048);
        assert_eq!(
            f.encode(Some([-2560., 0., 100., 50.]), true).unwrap().width,
            150
        );
        assert!(f.encode(Some([-10., 0., 100., 50.]), true).is_err());
    }
    #[test]
    fn mask_rgb_rects_zeroes_password_box_with_padding() {
        let mut rgb = vec![200u8; 20 * 20 * 3];
        mask_rgb_rects(&mut rgb, 20, 20, [0, 0, 20, 20], &[[5, 6, 10, 11]], 2);
        // Inside padded box (3..12, 4..13) -> black (0, 0, 0)
        let inside_idx = (4 * 20 + 3) * 3;
        assert_eq!(&rgb[inside_idx..inside_idx + 3], &[0, 0, 0]);
        // Outside padded box -> untouched (200, 200, 200)
        let outside_idx = (2 * 20 + 2) * 3;
        assert_eq!(&rgb[outside_idx..outside_idx + 3], &[200, 200, 200]);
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

    #[test]
    fn box_downsampling_preserves_one_px_strokes_exact_solids_and_dimensions() {
        // 1) Solid colors remain exact across arbitrary non-integer ratios (4K -> 768 tiles)
        let solid_rgb = vec![123u8, 45, 210].repeat(3840 * 2160);
        let solid_down = downsample_rgb_box_fixed(&solid_rgb, 3840, 0, 0, 3840, 2160, 1152, 648);
        assert_eq!(solid_down.len(), 1152 * 648 * 3);
        assert!(solid_down.chunks_exact(3).all(|px| px == [123, 45, 210]));

        // 2) 1px vertical & horizontal black strokes on white background NEVER vanish at 4K -> 1152x648
        let mut f = frame();
        f.rgb.fill(255);
        // Place a 1px vertical line at x=9 (which nearest-neighbor col*3840/1152 completely skips!)
        for y in 0..2160 {
            let idx = (y * 3840 + 9) * 3;
            f.rgb[idx..idx + 3].fill(0);
        }
        // Place a 1px horizontal line at y=9 (likewise skipped by nearest-neighbor row*2160/648)
        for x in 0..3840 {
            let idx = (9 * 3840 + x) * 3;
            f.rgb[idx..idx + 3].fill(0);
        }
        let enc = f.encode(None, false).unwrap();
        assert_eq!(enc.width, 1313);
        assert_eq!(enc.height, 733);
        assert!(enc.tiles <= 1024);

        let down = downsample_rgb_box_fixed(&f.rgb, 3840, 0, 0, 3840, 2160, 1125, 627);
        // Column 2 covers [6.82, 10.24) and must darken significantly from 255
        let col2_px = down[(100 * 1125 + 2) * 3];
        assert!(col2_px < 200, "1px vertical stroke at x=9 vanished: luma={col2_px}");
        // Row 2 covers [6.88, 10.33) and must darken significantly from 255
        let row2_px = down[(2 * 1125 + 100) * 3];
        assert!(row2_px < 200, "1px horizontal stroke at y=9 vanished: luma={row2_px}");

        // 3) 2px small icon stroke inside an ROI subset stays isolated to the ROI
        let mut roi_src = vec![240u8; 400 * 400 * 3];
        for y in 120..122 {
            for x in 140..160 {
                let idx = (y * 400 + x) * 3;
                roi_src[idx..idx + 3].copy_from_slice(&[20, 40, 220]);
            }
        }
        let roi_down = downsample_rgb_box_fixed(&roi_src, 400, 100, 100, 200, 200, 60, 60);
        assert_eq!(roi_down.len(), 60 * 60 * 3);
        let min_r = roi_down
            .chunks_exact(3)
            .map(|px| px[0])
            .min()
            .unwrap();
        assert!(min_r < 220, "2px stroke in ROI lost during downscale: min_r={min_r}");
    }
}
