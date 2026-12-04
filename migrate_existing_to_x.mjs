import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import admin from 'firebase-admin';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const apply = process.argv.includes('--apply');

const serviceAccountPath = path.join(__dirname, 'serviceAccountKey.json');
if (!fs.existsSync(serviceAccountPath)) {
  console.error('Error: serviceAccountKey.json が見つかりません。');
  process.exit(1);
}

const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

const X_DEFAULTS = {
  communityId: 'community_x',
  studyPhase: 'pilot',
  cohortId: 'seminar_pilot'
};

function hasCommunityId(data) {
  return typeof data?.communityId === 'string' && data.communityId.trim().length > 0;
}

function buildPatch(collectionName, data, forApply) {
  const patch = {
    communityId: X_DEFAULTS.communityId,
    studyPhase: (typeof data?.studyPhase === 'string' && data.studyPhase.trim()) ? data.studyPhase.trim() : X_DEFAULTS.studyPhase,
    cohortId: (typeof data?.cohortId === 'string' && data.cohortId.trim()) ? data.cohortId.trim() : X_DEFAULTS.cohortId
  };
  if (collectionName === 'participantsV4') {
    patch.updatedAt = forApply ? admin.firestore.FieldValue.serverTimestamp() : '<serverTimestamp>';
  }
  return patch;
}

async function migrateCollection(collectionName) {
  const snap = await db.collection(collectionName).get();
  const targets = [];

  for (const docSnap of snap.docs) {
    const data = docSnap.data();
    if (!hasCommunityId(data)) {
      targets.push({
        ref: docSnap.ref,
        id: docSnap.id,
        preview: buildPatch(collectionName, data, false),
        patch: buildPatch(collectionName, data, true)
      });
    }
  }

  console.log(`[${collectionName}] total=${snap.size}, target(missing communityId)=${targets.length}`);
  for (const item of targets) {
    console.log(`  - ${collectionName}/${item.id} -> ${JSON.stringify(item.preview)}`);
  }

  if (!apply || targets.length === 0) {
    return targets.length;
  }

  const CHUNK_SIZE = 400;
  for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
    const batch = db.batch();
    const chunk = targets.slice(i, i + CHUNK_SIZE);
    for (const item of chunk) {
      batch.update(item.ref, item.patch);
    }
    await batch.commit();
    console.log(`[${collectionName}] committed batch ${Math.floor(i / CHUNK_SIZE) + 1} (${chunk.length} docs)`);
  }

  return targets.length;
}

async function main() {
  console.log(apply ? 'MODE: APPLY (Firestoreを更新します)' : 'MODE: DRY-RUN (確認のみ。更新するには --apply を付けて実行してください)');
  console.log('NOTE: 移行前に npm run export または export_firestore.ps1 でバックアップを取得することを推奨します。');
  const partCount = await migrateCollection('participantsV4');
  const postCount = await migrateCollection('publicPostsV4');
  console.log(`Done. participantsV4=${partCount}, publicPostsV4=${postCount}, applied=${apply}`);
}

main().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
