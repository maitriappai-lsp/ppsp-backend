// ---------------------------------------------------------------------------
// Readable file names in R2 for facilitators' uploads.
//
// The app uploads the file first (POST /api/files), which stores it under a
// generated name like 1796316259132-3fa9c2b1d4e5f607.jpg, and then saves the
// uploads record (POST /api/uploads) with the beneficiary, material and date.
// Once that record is saved, nameUploadFile() renames the file to
//
//     <Beneficiary>_<Material>_<Date>.<ext>      e.g.  St-Marys-School-5-A_Chart-Paper_2026-12-08.jpg
//
// (a second file for the same beneficiary, material and date becomes ..._2, _3, ...),
// and updates the record's storage_path and file_url to match. The original file
// name the user picked stays in uploads.file_name and is what the app displays.
//
// This all happens on the server, so apps already in people's hands keep working
// and need no update. Nothing here can fail the upload: if the rename isn't possible
// the file simply keeps its generated name.
//
// Only R2 is renamed (local-disk development storage is left alone), and only files
// that still have a generated name that no other record uses -- so a client can't
// use this to move someone else's file.
// ---------------------------------------------------------------------------
const path = require('path');
const { rowToRecord } = require('./caseConvert');

// One piece of the name: letters (any language), marks and digits kept, everything
// else turned into a single hyphen. Apostrophes are dropped so "Mary's" stays "Marys".
function cleanPart(text) {
  return String(text === null || text === undefined ? '' : text)
    .normalize('NFC')
    .replace(/['\u2019]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

// <Beneficiary>_<Material>_<Date> without the extension.
function baseName({ school, className, section, material, date }) {
  const beneficiary = cleanPart([school, className, section].filter(Boolean).join(' ')) || 'Beneficiary';
  return `${beneficiary}_${cleanPart(material) || 'General'}_${date}`;
}

async function nameUploadFile(pool, saved, storage = require('./storage')) {
  try {
    if (!storage.r2Configured || !storage.isGeneratedKey(saved.storagePath)) return saved;

    // Another record already uses this file: leave it alone.
    const { rows: used } = await pool.query(
      `SELECT 1 FROM uploads WHERE storage_path = $1 AND id <> $2
       UNION ALL SELECT 1 FROM content WHERE storage_path = $1
       LIMIT 1`,
      [saved.storagePath, saved.id]
    );
    if (used.length) return saved;

    const { rows: bens } = await pool.query('SELECT school, class, section FROM beneficiaries WHERE id = $1', [saved.beneficiaryId]);
    const { rows: mats } = saved.materialId
      ? await pool.query('SELECT name FROM material_master WHERE id = $1', [saved.materialId])
      : { rows: [] };
    const ben = bens[0] || {};
    const date = String(saved.date || '').slice(0, 10) || new Date().toISOString().slice(0, 10);

    const base = baseName({ school: ben.school, className: ben.class, section: ben.section, material: mats[0]?.name, date });
    const ext = path.extname(saved.storagePath);

    const newKey = await storage.copyToFreeKey(saved.storagePath, base, ext);
    let updated;
    try {
      const { rows } = await pool.query(
        'UPDATE uploads SET storage_path = $2, file_url = $3 WHERE id = $1 RETURNING *',
        [saved.id, newKey, storage.publicUrlFor(newKey)]
      );
      updated = rows[0];
    } catch (err) {
      await storage.deleteObject(newKey).catch(() => {}); // the record still points at the old file
      throw err;
    }
    // The record now points at the new name, so the old copy can go.
    await storage.deleteObject(saved.storagePath).catch((err) => console.warn('Could not remove the old file', saved.storagePath, err.message));
    return updated ? rowToRecord(updated) : saved;
  } catch (err) {
    console.warn('Upload file not renamed:', err.message);
    return saved;
  }
}

module.exports = { nameUploadFile, cleanPart, baseName };
