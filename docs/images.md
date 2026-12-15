# Images

`<Image>` shows an image in the sizes the page needs. The server resizes it
and converts it to WebP (or AVIF), and the browser downloads the smallest one
that fills its place.

```tsx
import { Image } from '@jaldis/spark/image';

import hero from '../images/hero.jpg?image';

export default function Home() {
  return (
    <>
      <Image src={hero} alt="The harbour at dawn" sizes="100vw" priority />
      <Image src="/avatars/ada.png" alt="Ada" width={64} height={64} />
    </>
  );
}
```

`<Image>` renders a plain `<img>` with `srcset` and `sizes`. It has no
client-side code, so it works in server and client components alike.

## Props

| Prop              |                                                                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `src`             | A URL path, an allowed remote URL, or a `?image` import.                                            |
| `alt`             | Required.                                                                                           |
| `width`, `height` | The size it is shown at, in CSS pixels. Needed unless `fill` or a `?image` import gives them.       |
| `fill`            | Fill the positioned parent instead; `sizes` defaults to `100vw`.                                    |
| `sizes`           | How wide it is shown at each viewport, as for `<img sizes>`. Without it, `srcset` offers 1x and 2x. |
| `quality`         | 1 to 100; the nearest of `images.qualities` is used. Default 75.                                    |
| `priority`        | Preload it and load it first: for the image that is largest when the page appears.                  |
| `loading`         | `lazy` (default) or `eager`.                                                                        |
| `placeholder`     | `empty` (default), `blur` (a tiny version until the image arrives), or a `data:image/…` URL.        |
| `blurDataURL`     | The preview for `blur`; `?image` imports and local paths do without.                                |
| `unoptimized`     | Send the source as it is. SVG, `data:` and `blob:` sources always are.                              |
| `loader`          | `({ src, width, quality }) => url`: for images resized elsewhere, such as a CDN.                    |

Other props go to the `<img>`.

## `?image` imports

`import picture from './picture.jpg?image'` gives `{ src, width, height }`:
the file is served as a hashed asset and `<Image>` knows its size. The build
declares these modules in `.build/types/images.d.ts`.

## The endpoint

`/_spark/image?url=…&w=…&q=…` answers in Rust:

- `w` must be one of `images.deviceSizes` or `images.imageSizes`, and `q` one of
  `images.qualities`. Anything else is refused, so the server cannot be made to
  produce arbitrary sizes.
- Local paths come from the release's browser files (in `spark dev`, from Vite).
  Under a [base path](configuration.md#base-path) they may be written with
  or without it: imported files' URLs carry it.
  Remote URLs must match `images.remotePatterns`, redirects included.
- The format follows `Accept`: the first of `images.formats` the browser takes
  and the backend writes, otherwise the source's own (JPEG, or PNG).
- Images are scaled down, never up. EXIF orientation is applied and metadata
  removed. GIFs and animated WebP are sent as they are; SVG is refused.
- Results are kept in `.build/cache/images` for `images.minimumCacheTTL`
  seconds, or longer if a remote source says so, and a year for hashed build
  assets. The directory stays under `images.maxCacheBytes`: once over it, the
  least recently used results are removed until a tenth of it is free. Identical requests arriving together share one resize; resizes run
  a few at a time on threads of their own.

## Configuration

```ts
export default defineConfig({
  images: {
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    imageSizes: [32, 48, 64, 96, 128, 256, 384],
    qualities: [60, 75],
    formats: ['image/avif', 'image/webp'],
    remotePatterns: [{ protocol: 'https', hostname: '**.example.com', pathname: '/media/**' }],
    minimumCacheTTL: 14400,
    maxCacheBytes: 512 * 1024 * 1024,
  },
});
```

The values shown are the defaults, except `qualities` (`[75]`), `formats`
(`['image/webp']`) and `remotePatterns` (none). `maxCacheBytes: 0` keeps
nothing on disk. In `hostname`, `*` stands for
one label and `**` for any number; in `pathname`, for path segments.

## Backends

Resizing is done by an image backend:

- **`RustImages`** (the default, and what the published server binaries use):
  the `image` crate to decode, `fast_image_resize` to resize, libwebp (compiled
  in) for WebP. It writes WebP, JPEG and PNG, not AVIF, and needs nothing
  installed.
- **`Libvips`**, with the `libvips` feature of the `spark-framework` crate:
  libvips must be installed where the server is built and where it runs. It
  decodes JPEG and WebP at a reduced size, which is much faster for large
  photos, and with `Libvips::new(true)` writes AVIF through libheif (which
  needs an AV1 encoder, such as `libheif-plugin-aomenc` on Debian and Ubuntu).
- **Your own**, in an application with its own server binary (see
  [native code](native.md)):

```rust
use spark::images::{ImageBackend, ImageError, ImageFormat, ImageRequest};

struct Studio;

impl ImageBackend for Studio {
    fn name(&self) -> &str {
        "studio"
    }

    fn writes(&self, format: ImageFormat) -> bool {
        matches!(format, ImageFormat::Webp | ImageFormat::Avif)
    }

    fn transform(&self, source: &[u8], request: &ImageRequest) -> Result<Vec<u8>, ImageError> {
        studio::resize(source, request.width, request.quality, request.format)
            .map_err(|error| ImageError::Unreadable(error.to_string()))
    }
}

fn main() -> std::process::ExitCode {
    spark::cli::run(|builder| builder.native(native()).images(Studio))
}
```

A backend gets the source bytes and returns the encoded result. It must scale
down to at most `request.width`, keep the aspect ratio, apply the orientation
and drop metadata. `name()` is part of the cache key, so results of another
backend are never served.
