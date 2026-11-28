'use strict';
const fs = require('node:fs');
const { paths, ensureDirs } = require('./paths');

const DEFAULT_SETUP = {
  schema: 1,
  currentStep: 1,
  browser: null,   // { id, version, exe, installedAt }
  agent: null,     // { id, version, dir, installedAt }
  model: null,     // { providerId, baseUrl, model, vision, hasKey }
  completedAt: null,
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function getSetup() {
  ensureDirs();
  return { ...DEFAULT_SETUP, ...readJson(paths().setup, {}) };
}

function patchSetup(patch) {
  const cur = getSetup();
  const next = { ...cur, ...patch };
  writeJson(paths().setup, next);
  return next;
}

function getSettings() {
  ensureDirs();
  return readJson(paths().settings, { providers: {} });
}

function patchSettings(patch) {
  const cur = getSettings();
  const next = { ...cur, ...patch };
  writeJson(paths().settings, next);
  return next;
}

module.exports = { getSetup, patchSetup, getSettings, patchSettings, readJson, writeJson, DEFAULT_SETUP };
