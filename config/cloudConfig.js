const cloudinary = require('cloudinary').v2;
const multer = require('multer');
require('dotenv').config();

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true
});

// 🛠️ Custom multer storage engine for Cloudinary v2.
// Replaces the unmaintained `multer-storage-cloudinary` (which is locked to
// Cloudinary v1). It streams the uploaded file straight to Cloudinary and
// exposes the same fields the routes already rely on: `path` (secure URL),
// `filename` (public_id) and `secure_url`.
function createCloudinaryStorage(params = {}) {
    return {
        _handleFile(req, file, cb) {
            const uploadStream = cloudinary.uploader.upload_stream(
                {
                    folder: params.folder,
                    resource_type: params.resourceType || 'image',
                    transformation: params.transformation,
                },
                (err, result) => {
                    if (err) return cb(err);
                    cb(null, {
                        path: result.secure_url,
                        filename: result.public_id,
                        secure_url: result.secure_url,
                        size: result.bytes,
                    });
                }
            );
            file.stream.on('error', cb);
            file.stream.pipe(uploadStream);
        },
        // multer calls this to undo an upload when the request fails part way
        // (a file over the size limit, for one). Cleanup must never take the
        // process down: a throw here is outside any request handler, so a
        // misconfigured or unreachable Cloudinary is logged and ignored.
        _removeFile(req, file, cb) {
            if (!file || !file.filename) return cb(null);
            let done = false;
            const finish = () => { if (!done) { done = true; cb(null); } };
            try {
                const pending = cloudinary.uploader.destroy(file.filename, finish);
                if (pending && typeof pending.catch === 'function') pending.catch(finish);
            } catch (err) {
                console.error('Cloudinary cleanup failed:', err.message);
                finish();
            }
        },
    };
}

const storage = createCloudinaryStorage({
    folder: 'lumina_uploads',
    transformation: [{ width: 1200, crop: 'limit' }, { quality: 'auto' }, { fetch_format: 'auto' }],
});

// 🔒 File size limit (5MB) and MIME type validation
const upload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB max
    fileFilter: (req, file, cb) => {
        const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
        if (allowedMimes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Only image files (JPEG, PNG, WEBP, GIF) are allowed.'), false);
        }
    }
});

// 🎬 Videos inside a post body (POST /blog/editor-video). Streamed straight to
// Cloudinary like images; no transformation at upload time, because Cloudinary
// converts on delivery (the route hands back an .mp4 URL, so an iPhone .mov
// still plays in Chrome and Firefox).
//
// 50MB: well inside Cloudinary's 100MB per-video ceiling on the free plan, and
// a couple of minutes of phone video at sensible quality.
const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
const VIDEO_MIMES = ['video/mp4', 'video/webm', 'video/quicktime'];

const videoUpload = multer({
    storage: createCloudinaryStorage({ folder: 'lumina_videos', resourceType: 'video' }),
    limits: { fileSize: VIDEO_MAX_BYTES, files: 1 },
    fileFilter: (req, file, cb) => {
        if (VIDEO_MIMES.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Only MP4, WebM and MOV videos are allowed.'), false);
        }
    }
});

module.exports = {
    cloudinary,
    storage,
    upload, // Export pre-configured multer instance
    videoUpload,
    VIDEO_MAX_BYTES,
};
