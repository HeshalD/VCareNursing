// Helpers for photos taken with a phone camera (or picked from the gallery).
//
// Phone photos are 3-8 MB and are often all named "image.jpg", which broke the old
// "skip a file with the same name" duplicate check and trips the upload size limits.
// prepareImageFiles shrinks large JPEG/PNG photos and gives camera shots unique names.
// PDFs and small images pass through untouched.

const RESIZABLE = /^image\/(jpeg|jpg|png|heic|heif|webp)$/i;
const GENERIC_CAMERA_NAME = /^(image|photo|img)\.(jpe?g|png|heic|heif)$/i;

let photoCounter = 0;
const nextPhotoName = (ext = 'jpg') => {
  photoCounter += 1;
  return `photo-${Date.now()}-${photoCounter}.${ext}`;
};

const loadImage = (file) => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read the photo.')); };
  img.src = url;
});

// Returns a File: the original, or a JPEG re-encode no larger than maxDim on its long side.
export async function prepareImageFile(file, { maxDim = 1800, quality = 0.82, minBytes = 900 * 1024, fromCamera = false } = {}) {
  if (!file || !RESIZABLE.test(file.type || '')) return file;
  const rename = fromCamera || GENERIC_CAMERA_NAME.test(file.name || '');
  if (file.size <= minBytes && !/heic|heif|webp/i.test(file.type)) {
    return rename ? new File([file], nextPhotoName(file.type === 'image/png' ? 'png' : 'jpg'), { type: file.type, lastModified: file.lastModified }) : file;
  }
  try {
    const img = await loadImage(file);
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * scale);
    const h = Math.round(img.naturalHeight * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // PNG transparency -> white, since the output is JPEG
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || (blob.size >= file.size && /jpe?g|png/i.test(file.type))) {
      return rename ? new File([file], nextPhotoName(file.type === 'image/png' ? 'png' : 'jpg'), { type: file.type }) : file;
    }
    const base = rename ? nextPhotoName('jpg') : `${(file.name || 'photo').replace(/\.[^.]+$/, '')}.jpg`;
    return new File([blob], base, { type: 'image/jpeg', lastModified: Date.now() });
  } catch {
    return file; // the browser can't decode it (e.g. HEIC on desktop): upload as-is
  }
}

export async function prepareImageFiles(files, options) {
  return Promise.all(Array.from(files || []).map((f) => prepareImageFile(f, options)));
}

// Two picks count as the same file only if name, size and timestamp all match.
export const fileKey = (f) => `${f.name}|${f.size}|${f.lastModified}`;
