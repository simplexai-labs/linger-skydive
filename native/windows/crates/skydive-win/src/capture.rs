//! Full-monitor desktop capture (`CreateForMonitor` + `GetDC(None)` `BitBlt` fallback)
//! with optional single-HWND isolation when `SKYDIVE_RESTRICT_WINDOW` is set.
use crate::startup::Target;
use skydive_proto::Result;
use std::{
    collections::VecDeque,
    mem::size_of,
    ptr,
    thread,
    time::{Duration, Instant},
};
use windows::{
    core::{factory, Interface},
    Graphics::{
        Capture::*,
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HMODULE, INVALID_HANDLE_VALUE, RECT},
        Graphics::{
            Direct3D::*,
            Direct3D11::*,
            Dwm::*,
            Dxgi::{Common::*, IDXGIDevice},
            Gdi::*,
        },
        System::WinRT::{Direct3D11::*, Graphics::Capture::IGraphicsCaptureItemInterop, *},
        UI::WindowsAndMessaging::*,
    },
};

pub const VISION_SHM_MAX_BYTES: usize = 4 * 1024 * 1024;
const VISION_SHM_DEFAULT_SLOTS: usize = 4;
const PAGE_READWRITE: u32 = 0x04;
const FILE_MAP_ALL_ACCESS: u32 = 0x000F_001F;
#[cfg(test)]
const FILE_MAP_READ: u32 = 0x0004;

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileMappingW(
        hfile: *mut core::ffi::c_void,
        lpfilemappingattributes: *const core::ffi::c_void,
        flprotect: u32,
        dwmaximumsizehigh: u32,
        dwmaximumsizelow: u32,
        lpname: *const u16,
    ) -> *mut core::ffi::c_void;
    #[cfg(test)]
    fn OpenFileMappingW(
        dwdesiredaccess: u32,
        binherithandle: i32,
        lpname: *const u16,
    ) -> *mut core::ffi::c_void;
    fn MapViewOfFile(
        hfilemappingobject: *mut core::ffi::c_void,
        dwdesiredaccess: u32,
        dwfileoffsethigh: u32,
        dwfileoffsetlow: u32,
        dwnumberofbytestomap: usize,
    ) -> *mut core::ffi::c_void;
    fn UnmapViewOfFile(lpbaseaddress: *const core::ffi::c_void) -> i32;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VisionShmDescriptor {
    pub name: String,
    pub len: usize,
    pub width: u32,
    pub height: u32,
    pub fmt: &'static str,
}

impl VisionShmDescriptor {
    pub fn to_json_value(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.name,
            "len": self.len,
            "width": self.width,
            "height": self.height,
            "fmt": self.fmt,
        })
    }
}

pub fn is_valid_win_shm_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 64 {
        return false;
    }
    if name.bytes().any(|b| b <= b' ' || b == b':' || b == b',') {
        return false;
    }
    let Some(tail) = name.strip_prefix("Local\\") else {
        return false;
    };
    !tail.is_empty()
        && tail
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
}

struct WinShmSlot {
    name: String,
    handle: *mut core::ffi::c_void,
}

impl Drop for WinShmSlot {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                let _ = CloseHandle(HANDLE(self.handle));
            }
            self.handle = ptr::null_mut();
        }
    }
}

pub struct VisionShmStagingRing {
    max_slots: usize,
    seq: u64,
    slots: VecDeque<WinShmSlot>,
}

impl VisionShmStagingRing {
    pub fn new(max_slots: usize) -> Self {
        Self {
            max_slots: max_slots.max(1),
            seq: 0,
            slots: VecDeque::new(),
        }
    }

    fn next_name(&mut self) -> String {
        self.seq = self.seq.wrapping_add(1).max(1);
        let pid = std::process::id();
        let nanos = Instant::now().elapsed().subsec_nanos() ^ (self.seq as u32).wrapping_mul(0x9E37_79B9);
        format!("Local\\sv_in_{pid:x}_{:x}_{nanos:08x}", self.seq)
    }

    pub fn stage(&mut self, jpeg: &[u8], width: u32, height: u32) -> Option<VisionShmDescriptor> {
        if jpeg.is_empty() || jpeg.len() > VISION_SHM_MAX_BYTES || width == 0 || height == 0 {
            return None;
        }
        let name = self.next_name();
        if !is_valid_win_shm_name(&name) {
            return None;
        }
        let mut wide: Vec<u16> = name.encode_utf16().collect();
        wide.push(0);

        let size_u64 = jpeg.len() as u64;
        let hi = (size_u64 >> 32) as u32;
        let lo = (size_u64 & 0xFFFF_FFFF) as u32;
        let handle = unsafe {
            CreateFileMappingW(
                INVALID_HANDLE_VALUE.0,
                ptr::null(),
                PAGE_READWRITE,
                hi,
                lo,
                wide.as_ptr(),
            )
        };
        if handle.is_null() {
            return None;
        }
        let last_err = unsafe { GetLastError() };
        if last_err == ERROR_ALREADY_EXISTS {
            unsafe {
                let _ = CloseHandle(HANDLE(handle));
            }
            return None;
        }
        let view = unsafe { MapViewOfFile(handle, FILE_MAP_ALL_ACCESS, 0, 0, jpeg.len()) };
        if view.is_null() {
            unsafe {
                let _ = CloseHandle(HANDLE(handle));
            }
            return None;
        }
        unsafe {
            ptr::copy_nonoverlapping(jpeg.as_ptr(), view.cast::<u8>(), jpeg.len());
            let _ = UnmapViewOfFile(view);
        }

        self.slots.push_back(WinShmSlot {
            name: name.clone(),
            handle,
        });
        while self.slots.len() > self.max_slots {
            self.slots.pop_front();
        }

        Some(VisionShmDescriptor {
            name,
            len: jpeg.len(),
            width,
            height,
            fmt: "jpeg",
        })
    }

    pub fn active_names(&self) -> Vec<&str> {
        self.slots.iter().map(|s| s.name.as_str()).collect()
    }

    pub fn clear(&mut self) {
        self.slots.clear();
    }
}

impl Default for VisionShmStagingRing {
    fn default() -> Self {
        Self::new(VISION_SHM_DEFAULT_SLOTS)
    }
}

pub fn env_vision_shm_enabled() -> bool {
    std::env::var("SKYDIVE_VISION_SHM")
        .map(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapturedFrame<T = Instant> {
    pub rgb: Vec<u8>,
    pub is_fresh: bool,
    pub captured_at: T,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct MonitorFrameCache<T = Instant> {
    last_rgb: Option<Vec<u8>>,
    last_captured_at: Option<T>,
}

impl<T: Copy> MonitorFrameCache<T> {
    fn new() -> Self {
        Self {
            last_rgb: None,
            last_captured_at: None,
        }
    }

    fn has_cached(&self) -> bool {
        self.last_rgb.is_some()
    }

    fn wait_budget(&self) -> Duration {
        if self.has_cached() {
            Duration::from_millis(16)
        } else {
            Duration::from_millis(120)
        }
    }

    fn record_fresh(&mut self, rgb: Vec<u8>, captured_at: T) -> CapturedFrame<T> {
        self.last_rgb = Some(rgb.clone());
        self.last_captured_at = Some(captured_at);
        CapturedFrame {
            rgb,
            is_fresh: true,
            captured_at,
        }
    }

    fn cached_fallback(&self) -> Option<CapturedFrame<T>> {
        let rgb = self.last_rgb.as_ref()?.clone();
        let captured_at = self.last_captured_at?;
        Some(CapturedFrame {
            rgb,
            is_fresh: false,
            captured_at,
        })
    }
}

pub struct Capture {
    gpu: Option<Gpu>,
    runtime: bool,
    last_frame_fresh: bool,
    last_captured_at: Option<Instant>,
    vision_shm_enabled: bool,
    vision_shm_ring: VisionShmStagingRing,
}

impl Capture {
    pub fn new() -> Self {
        let runtime = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_ok();
        let gpu = if runtime {
            unsafe { Gpu::new().ok() }
        } else {
            None
        };
        Self {
            gpu,
            runtime,
            last_frame_fresh: false,
            last_captured_at: None,
            vision_shm_enabled: env_vision_shm_enabled(),
            vision_shm_ring: VisionShmStagingRing::new(VISION_SHM_DEFAULT_SLOTS),
        }
    }

    pub fn set_vision_shm_enabled(&mut self, enabled: bool) {
        self.vision_shm_enabled = enabled;
        if !enabled {
            self.vision_shm_ring.clear();
        }
    }

    pub fn vision_shm_enabled(&self) -> bool {
        self.vision_shm_enabled
    }

    pub fn stage_vision_shm(
        &mut self,
        jpeg: &[u8],
        width: u32,
        height: u32,
    ) -> Option<VisionShmDescriptor> {
        if !self.vision_shm_enabled {
            return None;
        }
        self.vision_shm_ring.stage(jpeg, width, height)
    }

    pub fn last_capture_is_fresh(&self) -> bool {
        self.last_frame_fresh
    }

    pub fn last_captured_at(&self) -> Option<Instant> {
        self.last_captured_at
    }

    pub(crate) fn stop_monitor_stream(&mut self) {
        if let Some(gpu) = self.gpu.as_mut() {
            // MonitorStream::drop closes the live WGC session, pool and cached pixels.
            gpu.monitor_stream = None;
        }
        self.vision_shm_ring.clear();
        self.last_captured_at = None;
        self.last_frame_fresh = false;
    }

    pub fn image(&mut self, target: &Target) -> Result<Vec<u8>> {
        Ok(self.image_stamped(target)?.rgb)
    }

    pub fn image_static_monitor(&self, target: &Target) -> Result<Vec<u8>> {
        let w = (target.screen.right - target.screen.left).max(0) as usize;
        let h = (target.screen.bottom - target.screen.top).max(0) as usize;
        if w == 0 || h == 0 || w > 16384 || h > 16384 {
            return Err("invalid_display");
        }
        unsafe { gdi_monitor(target.screen, w, h) }
    }

    pub fn image_stamped(&mut self, target: &Target) -> Result<CapturedFrame> {
        if target.unrestricted {
            return self.image_monitor(target);
        }
        let rgb = self.image_single_window(target)?;
        let captured_at = Instant::now();
        self.last_frame_fresh = true;
        self.last_captured_at = Some(captured_at);
        Ok(CapturedFrame {
            rgb,
            is_fresh: true,
            captured_at,
        })
    }

    fn image_monitor(&mut self, target: &Target) -> Result<CapturedFrame> {
        let (width, height) = dimensions(target.screen)?;
        let gpu_frame = self
            .gpu
            .as_mut()
            .and_then(|gpu| unsafe { gpu.monitor(target.monitor, width, height).ok() });
        let frame = match gpu_frame {
            Some(captured) => captured,
            None => {
                let rgb = unsafe { gdi_monitor(target.screen, width, height)? };
                CapturedFrame {
                    rgb,
                    is_fresh: true,
                    captured_at: Instant::now(),
                }
            }
        };
        if frame.rgb.iter().all(|&v| v == 0) {
            return Err("capture_unavailable");
        }
        self.last_frame_fresh = frame.is_fresh;
        self.last_captured_at = Some(frame.captured_at);
        Ok(frame)
    }

    fn image_single_window(&mut self, target: &Target) -> Result<Vec<u8>> {
        let (width, height) = dimensions(target.screen)?;
        let mut rgb = vec![0; width * height * 3];
        eligible(target)?;
        let bounds = visible_bounds(target)?;
        let (w, h) = dimensions(bounds)?;
        let frame = self
            .gpu
            .as_ref()
            .and_then(|gpu| unsafe { gpu.window(target, w, h).ok() });
        let pixels = match frame {
            Some(pixels) => pixels,
            None => {
                eligible(target)?;
                target.check(None)?;
                unsafe { gdi(target, bounds, w, h)? }
            }
        };
        if visible_bounds(target)? != bounds {
            return Err("stale_display_frame");
        }
        eligible(target)?;
        let screen = target.screen;
        let left = bounds.left.max(screen.left);
        let right = bounds.right.min(screen.right);
        if left >= right {
            return Err("stale_display_frame");
        }
        for y in bounds.top.max(screen.top)..bounds.bottom.min(screen.bottom) {
            let src = ((y - bounds.top) as usize * w + (left - bounds.left) as usize) * 3;
            let dst = ((y - screen.top) as usize * width + (left - screen.left) as usize) * 3;
            let len = (right - left) as usize * 3;
            rgb[dst..dst + len].copy_from_slice(&pixels[src..src + len]);
        }
        if rgb.iter().all(|&v| v == 0) {
            return Err("capture_unavailable");
        }
        Ok(rgb)
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.vision_shm_ring.clear();
        self.gpu.take();
        if self.runtime {
            unsafe { RoUninitialize() };
        }
    }
}

fn dimensions(r: RECT) -> Result<(usize, usize)> {
    let w = r.right.saturating_sub(r.left);
    let h = r.bottom.saturating_sub(r.top);
    if !(1..=16384).contains(&w) || !(1..=16384).contains(&h) || w as u64 * h as u64 > 33_554_432 {
        return Err("stale_display_frame");
    }
    Ok((w as usize, h as usize))
}

fn eligible(target: &Target) -> Result<()> {
    unsafe {
        let mut affinity = 0;
        let mut cloaked = 0u32;
        if !IsWindowVisible(target.hwnd).as_bool()
            || IsIconic(target.hwnd).as_bool()
            || GetWindowDisplayAffinity(target.hwnd, &mut affinity).is_err()
            || affinity != WDA_NONE.0
            || DwmGetWindowAttribute(
                target.hwnd,
                DWMWA_CLOAKED,
                (&mut cloaked as *mut u32).cast(),
                4,
            )
            .is_err()
            || cloaked != 0
        {
            return Err("protected_app");
        }
    }
    Ok(())
}

fn visible_bounds(target: &Target) -> Result<RECT> {
    let mut rect = RECT::default();
    unsafe {
        DwmGetWindowAttribute(
            target.hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        )
        .map_err(|_| "stale_display_frame")?;
    }
    Ok(rect)
}

struct MonitorStream {
    monitor: isize,
    size: SizeInt32,
    _item: GraphicsCaptureItem,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    cache: MonitorFrameCache,
}

impl Drop for MonitorStream {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

struct Gpu {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    interop: IDirect3DDevice,
    monitor_stream: Option<MonitorStream>,
}

impl Gpu {
    unsafe fn new() -> windows::core::Result<Self> {
        let mut device = None;
        let mut context = None;
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
        let device = device.ok_or_else(windows::core::Error::empty)?;
        let context = context.ok_or_else(windows::core::Error::empty)?;
        let interop =
            CreateDirect3D11DeviceFromDXGIDevice(&device.cast::<IDXGIDevice>()?)?.cast()?;
        Ok(Self {
            device,
            context,
            interop,
            monitor_stream: None,
        })
    }

    unsafe fn monitor(
        &mut self,
        monitor: HMONITOR,
        w: usize,
        h: usize,
    ) -> windows::core::Result<CapturedFrame> {
        let monitor_key = monitor.0 as isize;
        let needs_recreate = self
            .monitor_stream
            .as_ref()
            .is_none_or(|s| s.monitor != monitor_key || s.size.Width as usize != w || s.size.Height as usize != h);

        if needs_recreate {
            self.monitor_stream = None;
            let interop_factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
            let item: GraphicsCaptureItem = interop_factory.CreateForMonitor(monitor)?;
            let size = item.Size()?;
            if size.Width as usize != w || size.Height as usize != h {
                return Err(windows::core::Error::empty());
            }
            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &self.interop,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                2,
                size,
            )?;
            let session = pool.CreateCaptureSession(&item)?;
            let _ = session.SetIsCursorCaptureEnabled(false);
            session.StartCapture()?;
            self.monitor_stream = Some(MonitorStream {
                monitor: monitor_key,
                size,
                _item: item,
                pool,
                session,
                cache: MonitorFrameCache::new(),
            });
        }

        let start = Instant::now();
        let wait_budget = self
            .monitor_stream
            .as_ref()
            .map_or(Duration::from_millis(120), |s| s.cache.wait_budget());

        loop {
            let mut latest_frame = None;
            if let Some(stream) = self.monitor_stream.as_ref() {
                while let Ok(f) = stream.pool.TryGetNextFrame() {
                    if let Some(prev) = latest_frame.replace(f) {
                        let _ = prev.Close();
                    }
                }
            }
            if let Some(frame) = latest_frame {
                let expected_size = self
                    .monitor_stream
                    .as_ref()
                    .map(|s| s.size)
                    .unwrap_or_default();
                if frame.ContentSize()? != expected_size {
                    let _ = frame.Close();
                    self.monitor_stream = None;
                    return Err(windows::core::Error::empty());
                }
                let surface: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
                let texture: ID3D11Texture2D = surface.GetInterface()?;
                let rgb = self.read(&texture, w, h)?;
                let _ = frame.Close();
                let captured_at = Instant::now();
                if let Some(stream) = self.monitor_stream.as_mut() {
                    return Ok(stream.cache.record_fresh(rgb, captured_at));
                }
                return Ok(CapturedFrame {
                    rgb,
                    is_fresh: true,
                    captured_at,
                });
            }
            if start.elapsed() >= wait_budget {
                if let Some(cached) = self
                    .monitor_stream
                    .as_ref()
                    .and_then(|s| s.cache.cached_fallback())
                {
                    return Ok(cached);
                }
                self.monitor_stream = None;
                return Err(windows::core::Error::empty());
            }
            thread::sleep(Duration::from_millis(2));
        }
    }

    unsafe fn window(&self, target: &Target, w: usize, h: usize) -> windows::core::Result<Vec<u8>> {
        let factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem = factory.CreateForWindow(target.hwnd)?;
        let size = item.Size()?;
        if size.Width as usize != w || size.Height as usize != h {
            return Err(windows::core::Error::empty());
        }
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &self.interop,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            1,
            size,
        )?;
        let session = pool.CreateCaptureSession(&item)?;
        let result = (|| {
            session.SetIsCursorCaptureEnabled(false)?;
            session.StartCapture()?;
            let start = Instant::now();
            loop {
                if let Ok(frame) = pool.TryGetNextFrame() {
                    if frame.ContentSize()? != size {
                        return Err(windows::core::Error::empty());
                    }
                    let surface: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
                    let texture: ID3D11Texture2D = surface.GetInterface()?;
                    let result = self.read(&texture, w, h);
                    let _ = frame.Close();
                    return result;
                }
                if start.elapsed() > Duration::from_millis(100) {
                    return Err(windows::core::Error::empty());
                }
                thread::sleep(Duration::from_millis(2));
            }
        })();
        let _ = session.Close();
        let _ = pool.Close();
        result
    }

    unsafe fn read(
        &self,
        texture: &ID3D11Texture2D,
        w: usize,
        h: usize,
    ) -> windows::core::Result<Vec<u8>> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
        if desc.Width as usize != w
            || desc.Height as usize != h
            || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
        {
            return Err(windows::core::Error::empty());
        }
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        desc.MiscFlags = 0;
        let mut copy = None;
        self.device.CreateTexture2D(&desc, None, Some(&mut copy))?;
        let copy = copy.ok_or_else(windows::core::Error::empty)?;
        self.context.CopyResource(&copy, texture);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        self.context
            .Map(&copy, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        let pixels = packed(mapped.pData.cast(), mapped.RowPitch as usize, w, h);
        self.context.Unmap(&copy, 0);
        pixels.ok_or_else(windows::core::Error::empty)
    }
}

unsafe fn packed(data: *const u8, pitch: usize, w: usize, h: usize) -> Option<Vec<u8>> {
    if data.is_null() || pitch < w * 4 {
        return None;
    }
    let mut rgb = Vec::with_capacity(w * h * 3);
    for y in 0..h {
        for pixel in std::slice::from_raw_parts(data.add(y * pitch), w * 4)
            .as_chunks::<4>()
            .0
        {
            rgb.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
        }
    }
    Some(rgb)
}

unsafe fn gdi_monitor(screen: RECT, w: usize, h: usize) -> Result<Vec<u8>> {
    let dc = GetDC(None);
    if dc.is_invalid() {
        return Err("capture_unavailable");
    }
    let copy = CreateCompatibleDC(Some(dc));
    let result = (|| {
        if copy.is_invalid() {
            return Err("capture_unavailable");
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)
            .map_err(|_| "capture_unavailable")?;
        let old = SelectObject(copy, HGDIOBJ(bitmap.0));
        let success = !old.is_invalid()
            && BitBlt(
                copy,
                0,
                0,
                w as i32,
                h as i32,
                Some(dc),
                screen.left,
                screen.top,
                SRCCOPY,
            )
            .is_ok()
            && GdiFlush().as_bool();
        let rgb = if success {
            packed(bits.cast(), w * 4, w, h)
        } else {
            None
        };
        if !old.is_invalid() {
            SelectObject(copy, old);
        }
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        rgb.ok_or("capture_unavailable")
    })();
    if !copy.is_invalid() {
        let _ = DeleteDC(copy);
    }
    let _ = ReleaseDC(None, dc);
    result
}

unsafe fn gdi(target: &Target, bounds: RECT, w: usize, h: usize) -> Result<Vec<u8>> {
    let style = GetWindowLongPtrW(target.hwnd, GWL_EXSTYLE) as u32;
    if style & (WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0 | WS_EX_NOREDIRECTIONBITMAP.0) != 0
        || bounds.left < target.window.left
        || bounds.top < target.window.top
        || bounds.right > target.window.right
        || bounds.bottom > target.window.bottom
    {
        return Err("capture_unavailable");
    }
    let dc = GetWindowDC(Some(target.hwnd));
    if dc.is_invalid() {
        return Err("capture_unavailable");
    }
    let copy = CreateCompatibleDC(Some(dc));
    let result = (|| {
        if copy.is_invalid() {
            return Err("capture_unavailable");
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)
            .map_err(|_| "capture_unavailable")?;
        let old = SelectObject(copy, HGDIOBJ(bitmap.0));
        let success = !old.is_invalid()
            && BitBlt(
                copy,
                0,
                0,
                w as i32,
                h as i32,
                Some(dc),
                bounds.left - target.window.left,
                bounds.top - target.window.top,
                SRCCOPY,
            )
            .is_ok()
            && GdiFlush().as_bool();
        let rgb = if success {
            packed(bits.cast(), w * 4, w, h)
        } else {
            None
        };
        if !old.is_invalid() {
            SelectObject(copy, old);
        }
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        rgb.ok_or("capture_unavailable")
    })();
    if !copy.is_invalid() {
        let _ = DeleteDC(copy);
    }
    ReleaseDC(Some(target.hwnd), dc);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packed_rgb_omits_pitch_padding() {
        let bgra = [3, 2, 1, 0, 8, 8, 8, 8, 6, 5, 4, 0, 9, 9, 9, 9];
        assert_eq!(
            unsafe { packed(bgra.as_ptr(), 8, 1, 2) },
            Some(vec![1, 2, 3, 4, 5, 6])
        );
        assert!(unsafe { packed(bgra.as_ptr(), 2, 1, 2) }.is_none());
    }

    #[test]
    fn corrupt_geometry_cannot_trigger_unbounded_allocations() {
        assert!(dimensions(RECT::default()).is_err());
        assert!(dimensions(RECT {
            left: i32::MIN,
            right: i32::MAX,
            top: 0,
            bottom: 1
        })
        .is_err());
        assert!(dimensions(RECT {
            left: 0,
            right: 16384,
            top: 0,
            bottom: 16384
        })
        .is_err());
    }

    #[test]
    fn monitor_frame_cache_distinguishes_cached_fallback_and_preserves_original_timestamp() {
        let mut cache = MonitorFrameCache::<u64>::new();
        assert!(!cache.has_cached());
        assert_eq!(cache.wait_budget(), Duration::from_millis(120));
        assert_eq!(cache.cached_fallback(), None);

        // Fresh DXGI frame arrives at t=1_000 ms
        let fresh = cache.record_fresh(vec![10, 20, 30], 1_000);
        assert!(fresh.is_fresh);
        assert_eq!(fresh.captured_at, 1_000);
        assert_eq!(fresh.rgb, vec![10, 20, 30]);
        assert!(cache.has_cached());
        assert_eq!(cache.wait_budget(), Duration::from_millis(16));

        // 16ms timeout fallback later must mark is_fresh=false and preserve t=1_000 (not stamp fresh timestamp!)
        let stale = cache.cached_fallback().unwrap();
        assert!(!stale.is_fresh);
        assert_eq!(stale.captured_at, 1_000);
        assert_eq!(stale.rgb, vec![10, 20, 30]);

        // Subsequent fresh DXGI frame updates timestamp and freshness
        let fresh2 = cache.record_fresh(vec![40, 50, 60], 1_250);
        assert!(fresh2.is_fresh);
        assert_eq!(fresh2.captured_at, 1_250);
        let stale2 = cache.cached_fallback().unwrap();
        assert!(!stale2.is_fresh);
        assert_eq!(stale2.captured_at, 1_250);
        assert_eq!(stale2.rgb, vec![40, 50, 60]);
    }

    fn read_win_shm(name: &str, len: usize) -> Option<Vec<u8>> {
        let mut wide: Vec<u16> = name.encode_utf16().collect();
        wide.push(0);
        let handle = unsafe { OpenFileMappingW(FILE_MAP_READ, 0, wide.as_ptr()) };
        if handle.is_null() {
            return None;
        }
        let view = unsafe { MapViewOfFile(handle, FILE_MAP_READ, 0, 0, len) };
        let data = if !view.is_null() {
            let slice = unsafe { std::slice::from_raw_parts(view.cast::<u8>(), len) };
            let vec = slice.to_vec();
            unsafe {
                let _ = UnmapViewOfFile(view);
            }
            Some(vec)
        } else {
            None
        };
        unsafe {
            let _ = CloseHandle(HANDLE(handle));
        }
        data
    }

    #[test]
    fn win_shm_name_validation_matches_poly_strata() {
        assert!(is_valid_win_shm_name("Local\\sv_in_1a2b_1_00000001"));
        assert!(!is_valid_win_shm_name("Local\\"));
        assert!(!is_valid_win_shm_name("/sv_in_posix"));
        assert!(!is_valid_win_shm_name("Global\\sv_in_1"));
        assert!(!is_valid_win_shm_name("Local\\bad:colon"));
        assert!(!is_valid_win_shm_name("Local\\bad space"));
    }

    #[test]
    fn win_shm_staging_ring_writes_rotates_and_cleans_up_on_drop() {
        let mut ring = VisionShmStagingRing::new(2);
        let jpeg1 = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x10, 0x11, 0xFF, 0xD9];
        let jpeg2 = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x20, 0x21, 0xFF, 0xD9];
        let jpeg3 = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x30, 0x31, 0xFF, 0xD9];

        let d1 = ring.stage(&jpeg1, 1280, 720).expect("stage 1");
        assert!(is_valid_win_shm_name(&d1.name));
        assert_eq!(d1.fmt, "jpeg");
        assert_eq!(d1.len, jpeg1.len());
        assert_eq!(
            d1.to_json_value(),
            serde_json::json!({
                "name": d1.name,
                "len": jpeg1.len(),
                "width": 1280,
                "height": 720,
                "fmt": "jpeg",
            })
        );
        assert_eq!(read_win_shm(&d1.name, d1.len).as_deref(), Some(&jpeg1[..]));

        let d2 = ring.stage(&jpeg2, 1280, 720).expect("stage 2");
        assert_ne!(d1.name, d2.name);
        assert_eq!(ring.active_names(), vec![d1.name.as_str(), d2.name.as_str()]);
        assert_eq!(read_win_shm(&d2.name, d2.len).as_deref(), Some(&jpeg2[..]));

        // 3rd push rotates out d1 handle so OpenFileMappingW returns None for d1
        let d3 = ring.stage(&jpeg3, 1280, 720).expect("stage 3");
        assert_eq!(ring.active_names(), vec![d2.name.as_str(), d3.name.as_str()]);
        assert_eq!(read_win_shm(&d1.name, d1.len), None);
        assert_eq!(read_win_shm(&d2.name, d2.len).as_deref(), Some(&jpeg2[..]));
        assert_eq!(read_win_shm(&d3.name, d3.len).as_deref(), Some(&jpeg3[..]));

        let name2 = d2.name.clone();
        let name3 = d3.name.clone();
        drop(ring);
        assert_eq!(read_win_shm(&name2, jpeg2.len()), None);
        assert_eq!(read_win_shm(&name3, jpeg3.len()), None);
    }

    #[test]
    fn win_shm_staging_rejects_empty_and_oversized_and_respects_opt_in() {
        let mut ring = VisionShmStagingRing::new(2);
        assert!(ring.stage(&[], 100, 100).is_none());
        let huge = vec![0xAAu8; VISION_SHM_MAX_BYTES + 1];
        assert!(ring.stage(&huge, 100, 100).is_none());

        let mut cap = Capture {
            gpu: None,
            runtime: false,
            last_frame_fresh: false,
            last_captured_at: None,
            vision_shm_enabled: false,
            vision_shm_ring: VisionShmStagingRing::new(2),
        };
        let jpeg = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x42, 0xFF, 0xD9];
        assert!(cap.stage_vision_shm(&jpeg, 640, 360).is_none());
        cap.set_vision_shm_enabled(true);
        let desc = cap.stage_vision_shm(&jpeg, 640, 360).expect("opt-in stage");
        assert_eq!(read_win_shm(&desc.name, desc.len).as_deref(), Some(&jpeg[..]));
        cap.set_vision_shm_enabled(false);
        assert_eq!(read_win_shm(&desc.name, desc.len), None);
    }
}
