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

// Document metadata: layouts and pages export `metadata` or
// `generateMetadata`, merged from the root down to the page. React hoists the
// rendered tags into `<head>`.

import type { ReactNode } from 'react';

export type TitleTemplate = { template?: string; default?: string; absolute?: string };

export type Image = string | { url: string; width?: number; height?: number; alt?: string };

export type Icon = string | { url: string; type?: string; sizes?: string; media?: string };

export type Metadata = {
  /** A string, or `{ template: '%s · Site', default: 'Site' }` for the segments below. */
  title?: string | TitleTemplate;
  description?: string;
  keywords?: string | string[];
  applicationName?: string;
  authors?: Array<{ name: string; url?: string }>;
  robots?: string | { index?: boolean; follow?: boolean };
  alternates?: { canonical?: string; languages?: Record<string, string> };
  openGraph?: {
    title?: string;
    description?: string;
    url?: string;
    siteName?: string;
    type?: string;
    locale?: string;
    images?: Image | Image[];
  };
  twitter?: {
    card?: 'summary' | 'summary_large_image' | 'app' | 'player';
    title?: string;
    description?: string;
    site?: string;
    creator?: string;
    images?: Image | Image[];
  };
  icons?: { icon?: Icon | Icon[]; apple?: Icon | Icon[]; shortcut?: Icon | Icon[] };
  manifest?: string;
  appleWebApp?:
    | boolean
    | {
        capable?: boolean;
        title?: string;
        statusBarStyle?: 'default' | 'black' | 'black-translucent';
      };
  /** Any other `<meta name="…">` tags. */
  other?: Record<string, string>;
};

export type ThemeColor = string | { color: string; media?: string };

export type Viewport = {
  width?: string | number;
  initialScale?: number;
  minimumScale?: number;
  maximumScale?: number;
  userScalable?: boolean;
  viewportFit?: 'auto' | 'cover' | 'contain';
  themeColor?: ThemeColor | ThemeColor[];
  colorScheme?: string;
};

/** What a segment's module may export for its metadata. */
export type MetadataSource = {
  metadata?: Metadata;
  generateMetadata?: (
    props: Record<string, unknown>,
    parent: Promise<Metadata>,
  ) => Metadata | Promise<Metadata>;
  viewport?: Viewport;
  generateViewport?: (props: Record<string, unknown>) => Viewport | Promise<Viewport>;
};

/** A segment along the way to the page, as the merge sees it. */
export type MetadataLevel = {
  key: string;
  part: 'layout' | 'page';
  module: MetadataSource;
  props: Record<string, unknown>;
};

/** The resolved metadata, with the title already put through its template. */
export type ResolvedMetadata = Omit<Metadata, 'title'> & { title?: string };

/** Raised when a segment's `generateMetadata` throws, naming the segment. */
export class MetadataFailure extends Error {
  readonly level: MetadataLevel;
  readonly reason: unknown;

  constructor(level: MetadataLevel, reason: unknown) {
    super(`resolving the metadata of ${level.key} failed`);
    this.level = level;
    this.reason = reason;
  }
}

function applyTitle(
  current: { text: string | undefined; template: string | undefined },
  title: Metadata['title'],
): { text: string | undefined; template: string | undefined } {
  if (title === undefined) return current;
  if (typeof title === 'string') {
    return {
      text: current.template === undefined ? title : current.template.replace('%s', title),
      template: current.template,
    };
  }
  const text =
    title.absolute ??
    (title.default === undefined
      ? current.text
      : current.template === undefined
        ? title.default
        : current.template.replace('%s', title.default));
  // A template applies to the segments below the one that sets it.
  return { text, template: title.template ?? current.template };
}

/** Merge metadata from the root down: later segments override earlier keys. */
export async function resolveMetadata(levels: readonly MetadataLevel[]): Promise<{
  metadata: ResolvedMetadata;
  viewport: Viewport;
}> {
  let merged: Omit<Metadata, 'title'> = {};
  let title: { text: string | undefined; template: string | undefined } = {
    text: undefined,
    template: undefined,
  };
  let viewport: Viewport = {};
  for (const level of levels) {
    let own: Metadata | undefined;
    let ownViewport: Viewport | undefined;
    try {
      own =
        level.module.generateMetadata === undefined
          ? level.module.metadata
          : await level.module.generateMetadata(level.props, Promise.resolve({ ...merged }));
      ownViewport =
        level.module.generateViewport === undefined
          ? level.module.viewport
          : await level.module.generateViewport(level.props);
    } catch (reason) {
      throw new MetadataFailure(level, reason);
    }
    if (own !== undefined) {
      const { title: ownTitle, ...rest } = own;
      title = applyTitle(title, ownTitle);
      merged = { ...merged, ...rest };
    }
    if (ownViewport !== undefined) viewport = { ...viewport, ...ownViewport };
  }
  return {
    metadata: title.text === undefined ? merged : { ...merged, title: title.text },
    viewport,
  };
}

function list<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function imageUrl(image: Image): string {
  return typeof image === 'string' ? image : image.url;
}

function viewportContent(viewport: Viewport): string | undefined {
  const parts: string[] = [];
  if (viewport.width !== undefined) parts.push(`width=${String(viewport.width)}`);
  if (viewport.initialScale !== undefined)
    parts.push(`initial-scale=${String(viewport.initialScale)}`);
  if (viewport.minimumScale !== undefined)
    parts.push(`minimum-scale=${String(viewport.minimumScale)}`);
  if (viewport.maximumScale !== undefined)
    parts.push(`maximum-scale=${String(viewport.maximumScale)}`);
  if (viewport.userScalable !== undefined)
    parts.push(`user-scalable=${viewport.userScalable ? 'yes' : 'no'}`);
  if (viewport.viewportFit !== undefined) parts.push(`viewport-fit=${viewport.viewportFit}`);
  return parts.length === 0 ? undefined : parts.join(', ');
}

/** The tags for resolved metadata. React hoists them into `<head>`. */
export function renderMetadata(metadata: ResolvedMetadata, viewport: Viewport): ReactNode {
  const tags: ReactNode[] = [];
  const meta = (key: string, attributes: Record<string, string>) => {
    tags.push(<meta key={key} {...attributes} />);
  };
  const link = (key: string, attributes: Record<string, string | undefined>) => {
    tags.push(<link key={key} {...attributes} />);
  };

  if (metadata.title !== undefined) tags.push(<title key="title">{metadata.title}</title>);
  if (metadata.description !== undefined)
    meta('description', { name: 'description', content: metadata.description });
  if (metadata.applicationName !== undefined)
    meta('application-name', { name: 'application-name', content: metadata.applicationName });
  for (const [index, author] of (metadata.authors ?? []).entries()) {
    meta(`author-${String(index)}`, { name: 'author', content: author.name });
    if (author.url !== undefined)
      link(`author-link-${String(index)}`, { rel: 'author', href: author.url });
  }
  const keywords = list(metadata.keywords);
  if (keywords.length > 0) meta('keywords', { name: 'keywords', content: keywords.join(', ') });
  if (metadata.robots !== undefined) {
    const robots =
      typeof metadata.robots === 'string'
        ? metadata.robots
        : [
            metadata.robots.index === false ? 'noindex' : 'index',
            metadata.robots.follow === false ? 'nofollow' : 'follow',
          ].join(', ');
    meta('robots', { name: 'robots', content: robots });
  }
  if (metadata.alternates?.canonical !== undefined)
    link('canonical', { rel: 'canonical', href: metadata.alternates.canonical });
  for (const [language, href] of Object.entries(metadata.alternates?.languages ?? {})) {
    link(`alternate-${language}`, { rel: 'alternate', hrefLang: language, href });
  }

  const openGraph = metadata.openGraph;
  if (openGraph !== undefined) {
    const properties: Array<[string, string | undefined]> = [
      ['og:title', openGraph.title ?? metadata.title],
      ['og:description', openGraph.description ?? metadata.description],
      ['og:url', openGraph.url],
      ['og:site_name', openGraph.siteName],
      ['og:type', openGraph.type],
      ['og:locale', openGraph.locale],
    ];
    for (const [property, content] of properties) {
      if (content !== undefined) meta(property, { property, content });
    }
    for (const [index, image] of list(openGraph.images).entries())
      meta(`og:image-${String(index)}`, { property: 'og:image', content: imageUrl(image) });
  }
  const twitter = metadata.twitter;
  if (twitter !== undefined) {
    const names: Array<[string, string | undefined]> = [
      ['twitter:card', twitter.card],
      ['twitter:title', twitter.title ?? metadata.title],
      ['twitter:description', twitter.description ?? metadata.description],
      ['twitter:site', twitter.site],
      ['twitter:creator', twitter.creator],
    ];
    for (const [name, content] of names) {
      if (content !== undefined) meta(name, { name, content });
    }
    for (const [index, image] of list(twitter.images).entries())
      meta(`twitter:image-${String(index)}`, { name: 'twitter:image', content: imageUrl(image) });
  }

  const icons: Array<[string, Icon[]]> = [
    ['icon', list(metadata.icons?.icon)],
    ['apple-touch-icon', list(metadata.icons?.apple)],
    ['shortcut icon', list(metadata.icons?.shortcut)],
  ];
  for (const [rel, entries] of icons) {
    for (const [index, icon] of entries.entries()) {
      const details = typeof icon === 'string' ? { url: icon } : icon;
      link(`${rel}-${String(index)}`, {
        rel,
        href: details.url,
        type: details.type,
        sizes: details.sizes,
        media: details.media,
      });
    }
  }
  if (metadata.manifest !== undefined)
    link('manifest', { rel: 'manifest', href: metadata.manifest });
  const apple = metadata.appleWebApp;
  if (apple !== undefined && apple !== false) {
    const details = apple === true ? {} : apple;
    if (details.capable !== false)
      meta('apple-capable', { name: 'mobile-web-app-capable', content: 'yes' });
    if (details.title !== undefined)
      meta('apple-title', { name: 'apple-mobile-web-app-title', content: details.title });
    if (details.statusBarStyle !== undefined) {
      meta('apple-status', {
        name: 'apple-mobile-web-app-status-bar-style',
        content: details.statusBarStyle,
      });
    }
  }
  for (const [name, content] of Object.entries(metadata.other ?? {}))
    meta(`other-${name}`, { name, content });

  const content = viewportContent(viewport);
  if (content !== undefined) meta('viewport', { name: 'viewport', content });
  for (const [index, theme] of list(viewport.themeColor).entries()) {
    const details = typeof theme === 'string' ? { color: theme } : theme;
    meta(
      `theme-${String(index)}`,
      details.media === undefined
        ? { name: 'theme-color', content: details.color }
        : { name: 'theme-color', content: details.color, media: details.media },
    );
  }
  if (viewport.colorScheme !== undefined)
    meta('color-scheme', { name: 'color-scheme', content: viewport.colorScheme });
  return tags;
}
