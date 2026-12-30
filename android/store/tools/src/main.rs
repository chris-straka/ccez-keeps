//! Draw the two Play listing graphics without requiring an SVG renderer.
use ab_glyph::{Font, FontArc, ScaleFont, point};
use anyhow::{Context, Result, ensure};
use image::{Rgb, RgbImage};
use std::{
    env, fs,
    path::{Path, PathBuf},
};
type Color = Rgb<u8>;
const BG: Color = Rgb([27, 28, 30]);
const INK: Color = Rgb([232, 234, 237]);
const ACCENT: Color = Rgb([138, 180, 248]);
const MUTED: Color = Rgb([154, 160, 166]);

fn rect(img: &mut RgbImage, [x, y, right, bottom]: [u32; 4], radius: u32, color: Color) {
    for j in y..=bottom {
        for i in x..=right {
            let dx = radius.saturating_sub((i - x).min(right - i));
            let dy = radius.saturating_sub((j - y).min(bottom - j));
            if 4 * (dx * dx + dy * dy) <= (2 * radius + 1).pow(2) {
                img.put_pixel(i, j, color);
            }
        }
    }
}
fn mark(img: &mut RgbImage, s: f32, center: u32, y: u32, bg: Color) {
    let px = |n: u32| (s * n as f32).round_ties_even() as u32;
    // Keep odd widths centered on the tile, rounding both endpoints.
    let x = center - px(100);
    let (right, bottom) = (center + px(100), y + px(320));
    let stroke = px(28);
    rect(img, [x, y, right, bottom], px(20), INK);
    rect(
        img,
        [x + stroke, y + stroke, right - stroke, bottom - stroke],
        0,
        bg,
    );
    let line_x = center - px(200).div_ceil(2);
    for (offset, end, ink) in [(80, 160, ACCENT), (144, 160, MUTED), (208, 112, MUTED)] {
        let width = px(24);
        let top = y + px(offset) - (width - 1) / 2;
        rect(
            img,
            [line_x + px(40), top, line_x + px(end), top + width - 1],
            0,
            ink,
        );
    }
}
fn icon() -> RgbImage {
    let mut img = RgbImage::from_pixel(512, 512, BG);
    mark(&mut img, 1., 256, 96, BG);
    img
}
fn font() -> Result<FontArc> {
    [
        "/System/Library/Fonts/SFNSDisplay.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    .into_iter()
    .find_map(|p| FontArc::try_from_vec(fs::read(p).ok()?).ok())
    .context("Install Helvetica or DejaVu Sans to render the listing")
}
fn text(img: &mut RgbImage, font: &FontArc, s: &str, px: f32, y: f32, color: Color) -> Result<()> {
    let scale = px * font.height_unscaled() / font.units_per_em().context("Missing font size")?;
    let width = |size: f32| {
        let f = font.as_scaled(size);
        s.chars().map(|ch| f.h_advance(f.glyph_id(ch))).sum::<f32>()
    };
    let f = font.as_scaled(scale * (524. / width(scale)).min(1.));
    let mut cursor = point(480., y);
    let mut prev = None;
    for ch in s.chars() {
        let id = f.glyph_id(ch);
        if let Some(p) = prev {
            cursor.x += f.kern(p, id);
        }
        if let Some(g) =
            font.outline_glyph(id.with_scale_and_position(f.scale(), point(cursor.x.round(), y)))
        {
            let bounds = g.px_bounds();
            ensure!(
                bounds.max.x <= img.width() as f32 && bounds.max.y <= img.height() as f32,
                "Text outside the graphic"
            );
            g.draw(|x, y, a| {
                let pixel = img.get_pixel_mut(x + bounds.min.x as u32, y + bounds.min.y as u32);
                for (v, target) in pixel.0.iter_mut().zip(color.0) {
                    *v = (*v as f32 * (1. - a) + target as f32 * a).round() as u8;
                }
            });
        }
        cursor.x += f.h_advance(id).round();
        prev = Some(id);
    }
    Ok(())
}
fn feature(font: &FontArc) -> Result<RgbImage> {
    let mut img = RgbImage::from_pixel(1024, 500, BG);
    let tile = Rgb([36, 37, 38]);
    rect(&mut img, [110, 90, 430, 410], 70, tile);
    mark(&mut img, 0.625, 270, 150, tile);
    text(&mut img, font, "Keeps", 120., 223., INK)?;
    text(
        &mut img,
        font,
        "Fast, offline-first notes",
        44.,
        314.,
        MUTED,
    )?;
    text(
        &mut img,
        font,
        "that sync across devices.",
        44.,
        374.,
        MUTED,
    )?;
    rect(&mut img, [482, 413, 640, 418], 0, ACCENT);
    Ok(img)
}
fn main() -> Result<()> {
    let dir = match env::args().nth(1).as_deref() {
        Some("-h" | "--help") => {
            println!("keeps-graphics [output-directory]");
            return Ok(());
        }
        Some(path) => PathBuf::from(path),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("../graphics"),
    };
    let feature = feature(&font()?)?;
    fs::create_dir_all(&dir)?;
    icon().save(dir.join("icon-512.png"))?;
    feature.save(dir.join("feature-graphic-1024x500.png"))?;
    println!("Wrote listing graphics to {}", dir.display());
    Ok(())
}
#[test]
fn layout() -> Result<()> {
    let icon = icon();
    assert_eq!(icon.dimensions(), (512, 512));
    assert_eq!(*icon.get_pixel(156, 200), INK);
    assert_eq!(*icon.get_pixel(201, 176), ACCENT);
    let img = feature(&font()?)?;
    assert_eq!(img.dimensions(), (1024, 500));
    assert_eq!(*img.get_pixel(250, 200), ACCENT);
    assert_eq!(*img.get_pixel(490, 415), ACCENT);
    assert!(img.enumerate_pixels().any(|(x, _, p)| x > 480 && *p == INK));
    Ok(())
}
