use crate::color::Rgba;
use crate::error::CoreError;
use crate::geometry::{PhysicalPoint, PhysicalRect};

/// 截屏帧缓冲，采用自顶向下的 32 位 BGRA 布局，直接对齐 DXGI / CGImage / X11 ZPixmap 的
/// 32bpp 内存排布，避免绘制与跨平台传输时反复重排通道。
#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub bounds: PhysicalRect,
    pub bgra: Vec<u8>,
}

impl CapturedFrame {
    pub fn new(bounds: PhysicalRect, bgra: Vec<u8>) -> Result<Self, CoreError> {
        let expected = (bounds.width as usize)
            .saturating_mul(bounds.height as usize)
            .saturating_mul(4);
        if bounds.is_empty() || bgra.len() != expected {
            return Err(CoreError::InvalidDimensions {
                width: bounds.width,
                height: bounds.height,
                buffer_len: bgra.len(),
            });
        }
        Ok(Self { bounds, bgra })
    }

    /// 分配一帧全零的同尺寸缓冲，供多屏合成等场景复用。
    pub fn zeroed(bounds: PhysicalRect) -> Result<Self, CoreError> {
        let len = (bounds.width as usize)
            .saturating_mul(bounds.height as usize)
            .saturating_mul(4);
        Self::new(bounds, vec![0u8; len])
    }

    pub const fn width(&self) -> u32 {
        self.bounds.width
    }

    pub const fn height(&self) -> u32 {
        self.bounds.height
    }

    /// 行字节数（= width * 4），即 `CapturedFrame` 的紧密排布步长。
    pub fn stride(&self) -> usize {
        self.bounds.width as usize * 4
    }

    pub fn row_bytes(&self, local_y: u32) -> Option<&[u8]> {
        if local_y >= self.bounds.height {
            return None;
        }
        let stride = self.stride();
        let start = local_y as usize * stride;
        Some(&self.bgra[start..start + stride])
    }

    pub fn pixel_at_local(&self, x: u32, y: u32) -> Option<Rgba> {
        if x >= self.bounds.width || y >= self.bounds.height {
            return None;
        }
        let offset = ((y as usize) * (self.bounds.width as usize) + (x as usize)) * 4;
        let p = &self.bgra[offset..offset + 4];
        Some(Rgba::from_bgra([p[0], p[1], p[2], p[3]]))
    }

    pub fn pixel_at_global(&self, pt: PhysicalPoint) -> Option<Rgba> {
        if !self.bounds.contains(pt) {
            return None;
        }
        self.pixel_at_local((pt.x - self.bounds.x) as u32, (pt.y - self.bounds.y) as u32)
    }

    /// 以 4 字节为步长遍历全部像素。
    ///
    /// 这里刻意使用 `chunks_exact` 而非 `as_chunks`：后者要求 Rust 1.88，
    /// 而 Electron/Win7 用的 `.node` 需要用 1.77.2 工具链构建。
    pub fn pixels(&self) -> impl Iterator<Item = [u8; 4]> + '_ {
        self.bgra.chunks_exact(4).map(|c| [c[0], c[1], c[2], c[3]])
    }

    /// 转为 RGBA8888（alpha 统一置 255，屏幕截图本身就是不透明内容）。
    pub fn to_rgba8(&self) -> Vec<u8> {
        let mut rgba = Vec::with_capacity(self.bgra.len());
        self.write_rgba8_into(&mut rgba);
        rgba
    }

    /// 把 BGRA 转换为 RGBA 覆盖写入 `out`，复用调用方缓冲区。
    pub fn write_rgba8_into(&self, out: &mut Vec<u8>) {
        out.clear();
        out.reserve(self.bgra.len());
        for pixel in self.bgra.chunks_exact(4) {
            out.extend_from_slice(&[pixel[2], pixel[1], pixel[0], 255]);
        }
    }

    pub fn crop_global(&self, rect: PhysicalRect) -> Option<Self> {
        let clipped = self.bounds.intersect(&rect)?;
        let src_x = (clipped.x - self.bounds.x) as usize;
        let src_y = (clipped.y - self.bounds.y) as usize;
        let dst_w = clipped.width as usize;
        let dst_h = clipped.height as usize;
        let src_stride = self.stride();
        let dst_stride = dst_w * 4;

        let mut out = vec![0u8; dst_stride * dst_h];
        for row in 0..dst_h {
            let src_start = (src_y + row) * src_stride + src_x * 4;
            let dst_start = row * dst_stride;
            out[dst_start..dst_start + dst_stride]
                .copy_from_slice(&self.bgra[src_start..src_start + dst_stride]);
        }

        Some(Self {
            bounds: clipped,
            bgra: out,
        })
    }

    /// 把 `src` 按全局坐标叠加到当前帧，用于多屏逐屏采集后的合成。
    ///
    /// 返回是否有像素被写入。
    pub fn blit(&mut self, src: &CapturedFrame) -> bool {
        let Some(overlap) = self.bounds.intersect(&src.bounds) else {
            return false;
        };
        let dst_stride = self.stride();
        let src_stride = src.stride();
        let copy_len = overlap.width as usize * 4;
        for row in 0..overlap.height as usize {
            let dy = (overlap.y - self.bounds.y) as usize + row;
            let sy = (overlap.y - src.bounds.y) as usize + row;
            let dx = (overlap.x - self.bounds.x) as usize * 4;
            let sx = (overlap.x - src.bounds.x) as usize * 4;
            let dst = dy * dst_stride + dx;
            let start = sy * src_stride + sx;
            self.bgra[dst..dst + copy_len].copy_from_slice(&src.bgra[start..start + copy_len]);
        }
        true
    }

    pub fn encode_png(&self) -> Result<Vec<u8>, CoreError> {
        let mut out = Vec::new();
        self.encode_png_into(&mut out)?;
        Ok(out)
    }

    pub fn encode_png_into(&self, out: &mut Vec<u8>) -> Result<(), CoreError> {
        let mut rgba = Vec::with_capacity(self.bgra.len());
        self.write_rgba8_into(&mut rgba);

        let mut encoder = png::Encoder::new(&mut *out, self.width(), self.height());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(&rgba)?;
        Ok(())
    }

    /// 从内存中的 PNG 字节流解码还原为自顶向下 32 位 BGRA 帧（供历史记录与贴图压缩归档复用）。
    pub fn decode_png(origin: PhysicalPoint, png_bytes: &[u8]) -> Option<Self> {
        let decoder = png::Decoder::new(std::io::Cursor::new(png_bytes));
        let mut reader = decoder.read_info().ok()?;
        let mut buf = vec![0u8; reader.output_buffer_size()?];
        let info = reader.next_frame(&mut buf).ok()?;
        let bytes = &buf[..info.buffer_size()];
        let w = info.width;
        let h = info.height;
        let mut bgra = vec![0u8; (w as usize).checked_mul(h as usize)?.checked_mul(4)?];

        match info.color_type {
            png::ColorType::Rgba => {
                for (src, dst) in bytes.chunks_exact(4).zip(bgra.chunks_exact_mut(4)) {
                    dst.copy_from_slice(&[src[2], src[1], src[0], src[3]]);
                }
            }
            png::ColorType::Rgb => {
                for (src, dst) in bytes.chunks_exact(3).zip(bgra.chunks_exact_mut(4)) {
                    dst.copy_from_slice(&[src[2], src[1], src[0], 255]);
                }
            }
            _ => return None,
        }

        Self::new(PhysicalRect::new(origin.x, origin.y, w, h), bgra).ok()
    }
}
