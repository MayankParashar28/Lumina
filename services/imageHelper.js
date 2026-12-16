/**
 * Optimizes a Cloudinary image URL by injecting 'f_auto' and 'q_auto'.
 * This ensures WebP/Avif delivery and automatic quality adjustments.
 * 
 * @param {string} url - The original Cloudinary image URL
 * @param {object} options - Optional resizing parameters (width, height, crop)
 * @returns {string} - The optimized URL
 */
function optimizeImage(url, options = {}) {
    if (!url || typeof url !== 'string') return url;

    // Only process Cloudinary URLs. Others (like Pollinations.ai AI images) are returned as is.
    if (!url.includes('res.cloudinary.com')) return url;

    const { width, height, crop = 'fill' } = options;

    // Find the insertion point for transformations (after '/upload/')
    const uploadIndex = url.indexOf('/upload/');
    if (uploadIndex === -1) return url;

    // Define the new transformations
    let transformations = 'f_auto,q_auto';

    if (width) transformations += `,w_${width}`;
    if (height) transformations += `,h_${height}`;
    if (width || height) transformations += `,c_${crop}`;

    // Reconstruct the URL by inserting transformations after /upload/
    const part1 = url.substring(0, uploadIndex + 8); // includes '/upload/'
    const part2 = url.substring(uploadIndex + 8);

    return `${part1}${transformations}/${part2}`;
}

/**
 * The picture used when a post is shared (og:image / twitter:image).
 *
 * Link previews want 1200x630. Covers are uploaded at any size, and the tags used
 * to claim 1200x630 regardless, so previews were cropped or letterboxed by guess.
 * A Cloudinary cover is now cut to exactly that size, and only then are the
 * dimensions stated. JPEG rather than f_auto: some link scrapers do not read
 * WebP or AVIF. Other hosts are passed through with no dimensions claimed.
 *
 * @param {string} url
 * @returns {{url: string, width?: number, height?: number} | null}
 */
function shareImage(url) {
    if (!url || typeof url !== 'string') return null;
    const i = url.indexOf('/upload/');
    if (!url.includes('res.cloudinary.com') || i === -1) return { url };
    return {
        url: `${url.slice(0, i + 8)}c_fill,g_auto,w_1200,h_630,f_jpg,q_auto/${url.slice(i + 8)}`,
        width: 1200,
        height: 630,
    };
}

/**
 * A meta description cut to fit search results without breaking a word.
 * The old cut stopped at character 150 exactly, so snippets ended in "Am...".
 */
function excerpt(text, max = 155) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-]+$/, '') + '...';
}

module.exports = { optimizeImage, shareImage, excerpt };
