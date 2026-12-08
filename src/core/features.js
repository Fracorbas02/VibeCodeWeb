// src/core/features.js — auto-load de src/features/*.js (ordre alphabétique), chaque module exporte register(ctx)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadFeatures(ctx, featuresDir, logger) {
  let files = [];
  try {
    files = fs
      .readdirSync(featuresDir)
      .filter((f) => f.endsWith('.js'))
      .sort();
  } catch {
    return []; // pas de répertoire features → rien à charger
  }
  const loaded = [];
  for (const f of files) {
    try {
      const mod = await import(pathToFileURL(path.join(featuresDir, f)).href);
      if (typeof mod.register === 'function') {
        mod.register(ctx);
        loaded.push(f);
      } else {
        logger.warn('feature ignorée (pas de register(ctx)):', f);
      }
    } catch (err) {
      logger.error('échec du chargement de la feature', f, err && err.message ? err.message : err);
    }
  }
  return loaded;
}
