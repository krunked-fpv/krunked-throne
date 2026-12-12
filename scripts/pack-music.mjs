#!/usr/bin/env node
/**
 * Krunked Throne — 1-Command Clean-Room Soundtrack Packer (`npm run pack:music`).
 *
 * Scans C:\Users\alexg\Downloads\ (or --in <dir> / KT_MUSIC_IN_DIR) for operator-authored
 * source audio matching:
 *   kt-music-{campfire,desert,sewers,scrapyard,caves,frozen,labs,palace,boss,boss-throne}.{flac,wav,ogg,mp3}
 *
 * Trims leading/trailing silence, loudness-normalizes to -16 LUFS / -1.5 dBTP, encodes tight
 * 96 kbps stereo Ogg Vorbis into public/music/kt-*.ogg, and writes public/music/manifest.json
 * (auto-falling back across biome groups when only the core 6 tracks are supplied).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_INPUT_DIR = process.env.KT_MUSIC_IN_DIR || 'C:\\Users\\alexg\\Downloads';
const DEFAULT_OUTPUT_DIR = path.join(REPO_ROOT, 'public', 'music');

const SUPPORTED_EXTENSIONS = ['.flac', '.wav', '.ogg', '.mp3'];
const INPUT_STEMS = [
  'campfire',
  'desert',
  'sewers',
  'scrapyard',
  'caves',
  'frozen',
  'labs',
  'palace',
  'boss',
  'boss-throne',
];

/**
 * Maps all 16 logical Built-In music slots with graceful biome-group auto-fallback
 * when only the core 6 (campfire, desert, scrapyard, frozen, palace, boss) exist.
 */
const SLOT_FALLBACK_ORDER = {
  campfire: ['campfire'],
  desert: ['desert'],
  sewers: ['sewers', 'desert'],
  scrapyard: ['scrapyard', 'desert'],
  caves: ['caves', 'scrapyard', 'frozen', 'desert'],
  frozen: ['frozen', 'scrapyard', 'desert'],
  labs: ['labs', 'frozen', 'palace', 'scrapyard'],
  palace: ['palace', 'frozen', 'scrapyard'],
  boss1: ['boss', 'boss-throne'],
  boss2: ['boss', 'boss-throne'],
  boss3: ['boss', 'boss-throne'],
  boss4: ['boss-throne', 'boss'],
  boss4b: ['boss-throne', 'boss'],
  boss5: ['boss-throne', 'boss'],
  boss_dead: ['campfire'],
  game_over: ['campfire'],
};

const TRIM_SILENCE_FILTER =
  'silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB,' +
  'areverse,' +
  'silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB,' +
  'areverse';

function parseArgs(argv) {
  let inputDir = DEFAULT_INPUT_DIR;
  let outputDir = DEFAULT_OUTPUT_DIR;
  let clean = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--clean') {
      clean = true;
    } else if (arg === '--in' && argv[i + 1]) {
      inputDir = path.resolve(argv[++i]);
    } else if (arg === '--out' && argv[i + 1]) {
      outputDir = path.resolve(argv[++i]);
    }
  }
  return { inputDir, outputDir, clean, help };
}

function printUsage() {
  console.log('Usage: npm run pack:music -- [--in <dir>] [--out <dir>] [--clean]');
  console.log(`  Default input dir:  ${DEFAULT_INPUT_DIR}`);
  console.log(`  Default output dir: ${DEFAULT_OUTPUT_DIR}`);
  console.log('  Expected files:     kt-music-{campfire,desert,sewers,scrapyard,caves,frozen,labs,palace,boss,boss-throne}.{mp3,wav,ogg,flac}');
  console.log('  Core-6 auto-map:    campfire, desert, scrapyard, frozen, palace, boss');
}

function ensureFfmpeg() {
  const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (probe.error || probe.status !== 0) {
    console.error('[pack:music] ffmpeg was not found on PATH.');
    console.error('Install ffmpeg first, then re-run `npm run pack:music`:');
    console.error('  Windows (winget): winget install Gyan.FFmpeg');
    console.error('  Windows (choco):  choco install ffmpeg');
    console.error('  macOS (Homebrew): brew install ffmpeg');
    console.error('  Linux (apt):      sudo apt install ffmpeg');
    process.exit(1);
  }
}

function findSourceFiles(inputDir) {
  const found = new Map();
  if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
    return found;
  }

  const entries = fs.readdirSync(inputDir);
  const byLowerName = new Map();
  for (const name of entries) {
    byLowerName.set(name.toLowerCase(), name);
  }

  for (const stem of INPUT_STEMS) {
    for (const ext of SUPPORTED_EXTENSIONS) {
      const target = `kt-music-${stem}${ext}`.toLowerCase();
      const actual = byLowerName.get(target);
      if (actual) {
        const full = path.join(inputDir, actual);
        if (fs.statSync(full).isFile() && fs.statSync(full).size > 0) {
          found.set(stem, full);
          break;
        }
      }
    }
  }
  return found;
}

function parseLoudnormStats(stderrText) {
  const match = stderrText.match(/\{[\s\S]*?"input_i"\s*:[\s\S]*?\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    const inputI = Number(parsed.input_i);
    const inputTp = Number(parsed.input_tp);
    const inputLra = Number(parsed.input_lra);
    const inputThresh = Number(parsed.input_thresh);
    const targetOffset = Number(parsed.target_offset);
    if (
      !Number.isFinite(inputI) ||
      !Number.isFinite(inputTp) ||
      !Number.isFinite(inputLra) ||
      !Number.isFinite(inputThresh) ||
      !Number.isFinite(targetOffset)
    ) {
      return null;
    }
    return {
      inputI: parsed.input_i,
      inputTp: parsed.input_tp,
      inputLra: parsed.input_lra,
      inputThresh: parsed.input_thresh,
      targetOffset: parsed.target_offset,
    };
  } catch {
    return null;
  }
}

function encodeTrack(inputFile, outputFile) {
  // Pass 1: measure trimmed loudness for exact 2-pass linear normalization (-16 LUFS, -1.5 dBTP)
  const measureArgs = [
    '-hide_banner',
    '-nostats',
    '-i',
    inputFile,
    '-vn',
    '-af',
    `${TRIM_SILENCE_FILTER},loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json`,
    '-f',
    'null',
    '-',
  ];
  const pass1 = spawnSync('ffmpeg', measureArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const stats = pass1.status === 0 ? parseLoudnormStats(pass1.stderr || '') : null;

  const audioFilter = stats
    ? `${TRIM_SILENCE_FILTER},loudnorm=I=-16:TP=-1.5:LRA=11:` +
      `measured_I=${stats.inputI}:measured_TP=${stats.inputTp}:` +
      `measured_LRA=${stats.inputLra}:measured_thresh=${stats.inputThresh}:` +
      `offset=${stats.targetOffset}:linear=true`
    : 'loudnorm=I=-16:TP=-1.5:LRA=11';

  const encodeArgs = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputFile,
    '-vn',
    '-map_metadata',
    '-1',
    '-af',
    audioFilter,
    '-c:a',
    'libvorbis',
    '-b:a',
    '96k',
    '-ac',
    '2',
    '-ar',
    '44100',
    outputFile,
  ];
  const pass2 = spawnSync('ffmpeg', encodeArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (pass2.status !== 0) {
    throw new Error(pass2.stderr?.trim() || `ffmpeg exited with status ${pass2.status}`);
  }
}

function writeManifest(outputDir, tracks) {
  fs.mkdirSync(outputDir, { recursive: true });
  const manifestPath = path.join(outputDir, 'manifest.json');
  const payload = { version: 1, tracks };
  fs.writeFileSync(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return manifestPath;
}

function main() {
  const { inputDir, outputDir, clean, help } = parseArgs(process.argv.slice(2));
  if (help) {
    printUsage();
    return;
  }

  if (clean) {
    fs.mkdirSync(outputDir, { recursive: true });
    for (const file of fs.readdirSync(outputDir)) {
      if (/^kt-[a-z0-9-]+\.ogg$/i.test(file)) {
        fs.unlinkSync(path.join(outputDir, file));
      }
    }
    const manifestPath = writeManifest(outputDir, {});
    console.log(`[pack:music] Reset ${manifestPath} to empty manifest.`);
    return;
  }

  ensureFfmpeg();

  const found = findSourceFiles(inputDir);
  if (found.size === 0) {
    console.log(`[pack:music] No matching kt-music-*.{mp3,wav,ogg,flac} files found in ${inputDir}`);
    printUsage();
    const manifestPath = path.join(outputDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      writeManifest(outputDir, {});
    }
    return;
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const encodedByStem = new Map();

  for (const [stem, inputPath] of found.entries()) {
    const outName = `kt-${stem}.ogg`;
    const outPath = path.join(outputDir, outName);
    console.log(`[pack:music] Encoding ${path.basename(inputPath)} -> ${outName} (-16 LUFS, -1.5 dBTP, 96k stereo Ogg)...`);
    encodeTrack(inputPath, outPath);
    const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(1);
    console.log(`[pack:music]   OK (${sizeKb} KB)`);
    encodedByStem.set(stem, outName);
  }

  const tracks = {};
  for (const [slot, candidates] of Object.entries(SLOT_FALLBACK_ORDER)) {
    for (const stem of candidates) {
      const outName = encodedByStem.get(stem);
      if (outName) {
        tracks[slot] = outName;
        break;
      }
    }
  }

  const manifestPath = writeManifest(outputDir, tracks);
  console.log(
    `[pack:music] Packed ${encodedByStem.size} track(s) -> ${Object.keys(tracks).length} logical slot(s) in ${manifestPath}`,
  );
}

main();
