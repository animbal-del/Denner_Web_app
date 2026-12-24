import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Extract a clean storage path from any cover URL/path (Supabase URL, R2 URL,
// signed URL, or bare path) so the OG image can be served from R2 through the
// /api/media proxy (R2-backed, on the mydenner.com domain).
function normalizePath(value) {
  let s = String(value || '').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\/[^/]+\/storage\/v1\/object\/(?:public|sign|authenticated)\/[^/]+\//i, '');
  s = s.replace(/^https?:\/\/[^/]+\//i, '');
  const q = s.indexOf('?');
  if (q !== -1) s = s.slice(0, q);
  return s.replace(/^public\/property-media\//i, '').replace(/^property-media\//i, '').replace(/^\/+/, '').trim();
}

function pickCoverPath(coverImageUrl, mediaRow) {
  if (mediaRow?.storage_path) return normalizePath(mediaRow.storage_path);
  const fromCover = normalizePath(coverImageUrl);
  if (fromCover) return fromCover;
  if (mediaRow?.public_url) return normalizePath(mediaRow.public_url);
  return '';
}

export default async function handler(req, res) {
  const { shareCode } = req.query;

  if (!shareCode) {
    res.status(400).send('Missing shareCode');
    return;
  }

  if (!/^[A-Za-z0-9_-]{1,64}$/.test(shareCode)) {
    res.status(400).end('Invalid share code');
    return;
  }

  let property = null;
  let coverPath = null;

  try {
    // ── Step 1: resolve flat_id ─────────────────────────────
    // flat-42 format → parse directly (0 DB queries)
    // opaque code    → 1 DB query to property_share_links
    const flatIdMatch = /^flat-(\d+)$/i.exec(shareCode);
    let flatId = flatIdMatch ? Number(flatIdMatch[1]) : null;

    if (!flatId) {
      const { data: link } = await supabase
        .from('property_share_links')
        .select('flat_id')
        .eq('share_code', shareCode)
        .eq('is_active', true)
        .maybeSingle();
      flatId = link?.flat_id || null;
    }

    if (flatId) {
      // ── Step 2: fetch flat data + cover media IN PARALLEL ──
      // Previously 2-3 sequential round trips; now 1 parallel round trip
      const [flatRes, mediaRes] = await Promise.all([
        // Read-only lookup on inventory_flats (not public_listings) so a link to
        // a live flat that has aged off the website still gets its own preview.
        // This only SELECTs: it never touches updated_at, so it can't put an
        // old flat back on the website.
        supabase
          .from('inventory_flats')
          .select('id, society_name, locality, city, bhk, property_type, furnishing_status, sq_ft, cover_image_url, description, monthly_rent')
          .eq('id', flatId)
          .eq('listing_status', 'live')
          .maybeSingle(),
        supabase
          .from('inventory_flat_media')
          .select('public_url, storage_path')
          .eq('flat_id', flatId)
          .order('is_cover', { ascending: false })
          .order('sort_order', { ascending: true })
          .limit(1)
          .maybeSingle(),
      ]);

      property = flatRes.data;
      coverPath = pickCoverPath(property?.cover_image_url, mediaRes.data);
    }
  } catch {
    // serve generic OG on any error
  }

  const host = req.headers.host || '';
  const proto = host.startsWith('localhost') ? 'http' : 'https';
  const siteUrl = process.env.VITE_PUBLIC_SITE_URL || `${proto}://${host}`;
  const propertyUrl = `${siteUrl}/property/${shareCode}`;

  const title = property
    ? `${property.society_name} · ${property.bhk} · ${property.locality}, ${property.city} | Denner`
    : 'Denner — Find your next home';

  const description = property
    ? [
        property.bhk,
        property.property_type,
        property.furnishing_status,
        property.sq_ft ? `${property.sq_ft} sq ft` : null,
        `${property.locality}, ${property.city}`,
      ].filter(Boolean).join(' · ').slice(0, 200)
    : 'Browse verified rental properties on Denner.';

  const image = coverPath
    ? `${siteUrl}/api/media?path=${encodeURIComponent(coverPath)}&og=1`
    : `${siteUrl}/og-default.png`;

  // Structured data (JSON-LD). For a resolved property emit a RealEstateListing
  // with offer/address; otherwise a generic Organization block. JSON-LD is data,
  // not executable script, so it is allowed under the site's strict CSP.
  let jsonLd;
  if (property) {
    const listingName = [property.society_name, property.bhk, property.locality]
      .filter(Boolean).join(' · ');
    const listing = {
      '@context': 'https://schema.org',
      '@type': 'RealEstateListing',
      name: listingName,
      description,
      image,
      url: propertyUrl,
      address: {
        '@type': 'PostalAddress',
        addressLocality: property.locality || property.city || '',
        addressRegion: 'Maharashtra',
        addressCountry: 'IN',
      },
    };
    if (property.monthly_rent != null && property.monthly_rent !== '') {
      listing.offers = {
        '@type': 'Offer',
        price: String(property.monthly_rent),
        priceCurrency: 'INR',
        availability: 'https://schema.org/InStock',
        url: propertyUrl,
      };
    }
    jsonLd = listing;
  } else {
    jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Denner',
      url: siteUrl,
      logo: `${siteUrl}/og-default.png`,
      description: 'Rent verified flats in Pune. Move in with trust, not tension.',
    };
  }
  // JSON-LD lives in raw-text <script> context, so HTML-entity escaping would
  // corrupt the JSON. Only the "</" sequence can break out of the element; the
  // values themselves come from JSON.stringify (already string-safe) and the DB
  // text is escaped at the source. Neutralize "</" and U+2028/U+2029.
  const jsonLdScript = JSON.stringify(jsonLd)
    .replace(/<\//g, '<\\/')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Denner" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:image" content="${escapeHtml(image)}" />
  <meta property="og:image:type" content="${coverPath ? 'image/jpeg' : 'image/png'}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:url" content="${escapeHtml(`${siteUrl}/og/${shareCode}`)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(image)}" />
  <script type="application/ld+json">${jsonLdScript}</script>
</head>
<body>
  <p>Redirecting to <a href="${escapeHtml(propertyUrl)}">${escapeHtml(title)}</a>…</p>
</body>
</html>`;

  // Public preview data; harmless to allow cross-origin reads.
  res.setHeader('Access-Control-Allow-Origin', '*');
  // People get a plain redirect to the flat page. Preview readers (WhatsApp,
  // Facebook, ...) get the tags with NO redirect: Meta follows meta-refresh
  // to the SPA page and then shows the generic site preview instead.
  // Not CDN-cached, because the answer depends on the User-Agent.
  const ua = String(req.headers['user-agent'] || '');
  const isPreviewBot = /whatsapp|facebookexternalhit|facebot|meta-externalagent|twitterbot|telegrambot|slackbot|linkedinbot|discordbot|skypeuripreview|pinterest|googlebot|bingbot|applebot|embedly|iframely|redditbot|vkshare|quora link preview|preview|bot|crawler|spider/i.test(ua);
  if (!isPreviewBot) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Location', propertyUrl);
    res.status(302).end();
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (property) {
    // 24h CDN cache, serve stale for 7 days while revalidating in background
    res.setHeader('Cache-Control', 'private, max-age=0');
  } else {
    // generic/fallback OG (e.g. transient DB error): short cache only
    res.setHeader('Cache-Control', 'private, max-age=0');
  }
  res.status(200).send(html);
}
