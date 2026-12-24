// Staff-application upload middleware backed by AWS S3 (formerly Cloudinary).
// Accepts documents, profile picture and NIC card images in a single request.
// multer-s3 exposes the uploaded URL on `file.location`.

const multer = require('multer');
const multerS3 = require('multer-s3');
const { s3, BUCKET } = require('../config/s3Config');

const folderMap = {
  profile_picture: 'vcare_profile_pictures',
  nic_front: 'vcare_nic_cards',
  nic_back: 'vcare_nic_cards',
  documents: 'vcare_documents',
  grama_niladhari: 'vcare_compliance_docs',
  police_report: 'vcare_compliance_docs',
};

const uploadApplicationFiles = multer({
  storage: multerS3({
    s3,
    bucket: BUCKET,
    contentType: multerS3.AUTO_CONTENT_TYPE,
    key: (req, file, cb) => {
      const folder = folderMap[file.fieldname] || 'vcare_documents';
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${folder}/${Date.now()}_${safeName}`);
    },
  }),
  fileFilter: (req, file, cb) => {
    console.log('Processing file:', file.fieldname, file.originalname, file.mimetype);
    if (folderMap[file.fieldname] !== undefined) {
      console.log('File accepted:', file.fieldname);
      cb(null, true);
    } else {
      console.log('File rejected:', file.fieldname);
      cb(new Error('Unexpected field: ' + file.fieldname));
    }
  },
}).fields([
  { name: 'documents', maxCount: 5 },
  { name: 'profile_picture', maxCount: 1 },
  { name: 'nic_front', maxCount: 1 },
  { name: 'nic_back', maxCount: 1 },
  // Multi-page compliance documents (proxy staff creation); stored as pages via
  // services/complianceDocs.js, which also enforces the 5-page limit.
  { name: 'grama_niladhari', maxCount: 5 },
  { name: 'police_report', maxCount: 5 },
]);

// Compliance document pages (Grama Niladhari / Police report): up to 5 files per
// request under field "files", PDF/JPG/PNG only, 10 MB each.
const COMPLIANCE_MIME = /^(application\/pdf|image\/jpeg|image\/jpg|image\/png)$/;
const uploadCompliancePagesRaw = multer({
  storage: multerS3({
    s3,
    bucket: BUCKET,
    contentType: multerS3.AUTO_CONTENT_TYPE,
    key: (req, file, cb) => {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `vcare_compliance_docs/${Date.now()}_${safeName}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname !== 'files') return cb(new Error('Unexpected field: ' + file.fieldname));
    if (!COMPLIANCE_MIME.test(file.mimetype)) return cb(new Error('Only PDF, JPG and PNG files are allowed.'));
    cb(null, true);
  },
}).array('files', 5);

// Turns multer errors into a 400 JSON reply instead of the generic error handler.
const uploadCompliancePages = (req, res, next) => {
  uploadCompliancePagesRaw(req, res, (err) => {
    if (!err) return next();
    let message = err.message || 'Upload failed.';
    if (err.code === 'LIMIT_FILE_SIZE') message = 'Each file must be 10 MB or smaller.';
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') message = 'You can upload at most 5 files at a time.';
    return res.status(400).json({ message });
  });
};

const uploadPaymentReceipt = multer({
  storage: multerS3({
    s3,
    bucket: BUCKET,
    contentType: multerS3.AUTO_CONTENT_TYPE,
    key: (req, file, cb) => {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `vcare_payment_receipts/${Date.now()}_${safeName}`);
    },
  }),
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'receipt') {
      cb(null, true);
    } else {
      cb(new Error('Unexpected field: ' + file.fieldname));
    }
  },
}).single('receipt');

// Official documents (contractor agreement, ...) replaced from the admin panel. PDF only.
// Every upload gets a fresh key so earlier versions stay reachable for history/rollback.
const uploadManagedDocument = multer({
  storage: multerS3({
    s3,
    bucket: BUCKET,
    contentType: multerS3.AUTO_CONTENT_TYPE,
    key: (req, file, cb) => {
      const docKey = String(req.params.key || 'document').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      cb(null, `contracts/${docKey}_${Date.now()}.pdf`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname !== 'file') return cb(new Error('Unexpected field: ' + file.fieldname));
    if (file.mimetype !== 'application/pdf') return cb(new Error('Only PDF files are allowed.'));
    cb(null, true);
  },
}).single('file');

// Complaint attachments (client evidence, admin internal files): up to 5 images/PDFs, 10 MB each.
const COMPLAINT_MIME = /^(image\/(jpeg|png|webp|heic|heif|gif)|application\/pdf)$/;
const uploadComplaintFiles = multer({
  storage: multerS3({
    s3,
    bucket: BUCKET,
    contentType: multerS3.AUTO_CONTENT_TYPE,
    key: (req, file, cb) => {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `vcare_complaints/${Date.now()}_${safeName}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname !== 'files') return cb(new Error('Unexpected field: ' + file.fieldname));
    if (!COMPLAINT_MIME.test(file.mimetype)) return cb(new Error('Only images and PDF files are allowed.'));
    cb(null, true);
  },
}).array('files', 5);

module.exports = { uploadApplicationFiles, uploadCompliancePages, COMPLIANCE_MIME, uploadPaymentReceipt, uploadManagedDocument, uploadComplaintFiles };
