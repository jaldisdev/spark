//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026-present Jaldis B.V.
//
// Licensed under the MIT OR Apache-2.0 license (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://opensource.org/licenses/MIT
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//

// Images in the sizes a page needs. `<Image>` renders a plain `<img>` whose
// `srcset` points at the server's image endpoint (or a `loader`), so the
// browser downloads the smallest image that fills its place. It has no
// client-side code and works in server and client components alike.

import { preload } from 'react-dom';
import type { ComponentProps, CSSProperties, ReactNode } from 'react';

import { withBasePath } from './runtime/payload.js';

/** What an `import picture from './picture.jpg?image'` gives. */
export type StaticImageData = { src: string; width: number; height: number; blurDataURL?: string };

export type ImageLoaderProps = { src: string; width: number; quality: number };

/** Where the image of `src` at `width` lives: for images resized elsewhere. */
export type ImageLoader = (props: ImageLoaderProps) => string;

export type ImageProps = Omit<
  ComponentProps<'img'>,
  'src' | 'srcSet' | 'width' | 'height' | 'loading' | 'alt'
> & {
  src: string | StaticImageData;
  alt: string;
  /** The width the image is shown at, in CSS pixels. Needed unless `fill`. */
  width?: number;
  height?: number;
  /** Fill the positioned parent instead of having a size of its own. */
  fill?: boolean;
  /** How wide the image is shown at each viewport, as for `<img sizes>`. */
  sizes?: string;
  /** 1 to 100; the nearest configured quality is used. */
  quality?: number;
  /** Load it first: for the image that is largest when the page appears. */
  priority?: boolean;
  loading?: 'lazy' | 'eager';
  /** What shows until the image arrives: nothing, a blurred preview, or a data URL. */
  placeholder?: 'empty' | 'blur' | `data:image/${string}`;
  blurDataURL?: string;
  /** Send the source as it is. */
  unoptimized?: boolean;
  loader?: ImageLoader;
};

type ImageSettings = { deviceSizes: number[]; imageSizes: number[]; qualities: number[] };

declare const __SPARK_IMAGES__: ImageSettings | undefined;

const DEFAULTS: ImageSettings = {
  deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
  imageSizes: [32, 48, 64, 96, 128, 256, 384],
  qualities: [75],
};

// The build defines the application's settings; without the build (in unit
// tests) the defaults apply, which the server applies too.
const SETTINGS: ImageSettings =
  typeof __SPARK_IMAGES__ === 'undefined' ? DEFAULTS : __SPARK_IMAGES__;

/** The address of the server's resized image. */
export function imageUrl(src: string, width: number, quality: number): string {
  return withBasePath(
    `/_spark/image?url=${encodeURIComponent(src)}&w=${String(width)}&q=${String(quality)}`,
  );
}

function nearest(values: readonly number[], wanted: number): number {
  return values.reduce(
    (best, value) => (Math.abs(value - wanted) < Math.abs(best - wanted) ? value : best),
    values[0] ?? wanted,
  );
}

/** The widths a `srcset` lists, and whether they are width or density descriptors. */
export function srcsetWidths(
  width: number | undefined,
  sizes: string | undefined,
  settings: ImageSettings = SETTINGS,
): { widths: number[]; kind: 'w' | 'x' } {
  const all = [...new Set([...settings.imageSizes, ...settings.deviceSizes])].sort(
    (left, right) => left - right,
  );
  if (sizes !== undefined) {
    // An image never shown wider than a share of the viewport needs no
    // candidates below that share of the smallest screen.
    const shares = [...sizes.matchAll(/(?:^|[\s,(])(\d{1,3})vw/g)].map((match) => Number(match[1]));
    if (shares.length > 0) {
      const smallest = (settings.deviceSizes[0] ?? 0) * (Math.min(...shares) / 100);
      return { widths: all.filter((candidate) => candidate >= smallest), kind: 'w' };
    }
    return { widths: all, kind: 'w' };
  }
  if (width === undefined) return { widths: settings.deviceSizes, kind: 'w' };
  const largest = all[all.length - 1] ?? width;
  const widths = [width, width * 2].map(
    (wanted) => all.find((candidate) => candidate >= wanted) ?? largest,
  );
  return { widths: [...new Set(widths)], kind: 'x' };
}

function isStatic(src: string | StaticImageData): src is StaticImageData {
  return typeof src === 'object';
}

export function Image({
  src: source,
  alt,
  width: givenWidth,
  height: givenHeight,
  fill = false,
  sizes: givenSizes,
  quality: givenQuality,
  priority = false,
  loading,
  placeholder = 'empty',
  blurDataURL: givenBlur,
  unoptimized = false,
  loader,
  style,
  ...rest
}: ImageProps): ReactNode {
  const imported = isStatic(source) ? source : undefined;
  const src = imported?.src ?? (source as string);
  const width = givenWidth ?? (fill ? undefined : imported?.width);
  const height = givenHeight ?? (fill ? undefined : imported?.height);
  if (!fill && (width === undefined || height === undefined)) {
    throw new Error(
      `<Image src="${src}"> needs width and height, or fill; a static import provides them`,
    );
  }
  const sizes = givenSizes ?? (fill ? '100vw' : undefined);
  const quality =
    loader === undefined ? nearest(SETTINGS.qualities, givenQuality ?? 75) : (givenQuality ?? 75);
  // Vector and inline images gain nothing from resizing.
  const passThrough =
    unoptimized ||
    (loader === undefined &&
      (src.startsWith('data:') || src.startsWith('blob:') || /\.svg(?:[?#]|$)/i.test(src)));

  let srcSet: string | undefined;
  let finalSrc = src;
  if (!passThrough) {
    const locate =
      loader ?? ((props: ImageLoaderProps) => imageUrl(props.src, props.width, props.quality));
    const { widths, kind } = srcsetWidths(width, sizes);
    srcSet = widths
      .map(
        (candidate, index) =>
          `${locate({ src, width: candidate, quality })} ${String(kind === 'w' ? candidate : index + 1)}${kind}`,
      )
      .join(', ');
    finalSrc = locate({ src, width: widths[widths.length - 1] ?? width ?? 0, quality });
  }

  const blur =
    placeholder === 'empty'
      ? undefined
      : placeholder !== 'blur'
        ? placeholder
        : (givenBlur ??
          imported?.blurDataURL ??
          (passThrough || loader !== undefined
            ? undefined
            : imageUrl(src, Math.min(...SETTINGS.imageSizes, ...SETTINGS.deviceSizes), quality)));
  if (placeholder === 'blur' && blur === undefined) {
    throw new Error(`<Image src="${src}" placeholder="blur"> needs blurDataURL`);
  }
  const placeholderStyle: CSSProperties =
    blur === undefined
      ? {}
      : {
          backgroundImage: `url(${JSON.stringify(blur)})`,
          backgroundSize: style?.objectFit ?? 'cover',
          backgroundPosition: style?.objectPosition ?? '50% 50%',
          backgroundRepeat: 'no-repeat',
        };
  const fillStyle: CSSProperties = fill
    ? { position: 'absolute', inset: 0, width: '100%', height: '100%' }
    : {};

  if (priority) {
    preload(finalSrc, {
      as: 'image',
      fetchPriority: 'high',
      ...(srcSet === undefined ? {} : { imageSrcSet: srcSet }),
      ...(sizes === undefined ? {} : { imageSizes: sizes }),
    });
  }

  return (
    <img
      {...rest}
      alt={alt}
      src={finalSrc}
      srcSet={srcSet}
      sizes={sizes}
      width={fill ? undefined : width}
      height={fill ? undefined : height}
      loading={priority ? 'eager' : (loading ?? 'lazy')}
      fetchPriority={priority ? 'high' : rest.fetchPriority}
      decoding={rest.decoding ?? 'async'}
      // Alt text would show in the image's place while it loads.
      style={{ color: 'transparent', ...fillStyle, ...placeholderStyle, ...style }}
    />
  );
}
