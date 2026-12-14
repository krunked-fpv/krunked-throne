export {
  BitmapFontRenderer,
  DEFAULT_NT_TEXT_COLOR,
  NT_COLOR_TOKENS,
  computeShadowPassAlpha,
  measurePlainLineWidth,
  measureText,
  parseMarkupLines,
  resolveFontGlyph,
  stripMarkup,
  wrapMarkupText,
  type ColoredRun,
  type DrawTextOptions,
  type ParsedTextLine,
  type TextAlign,
  type TextBaseline,
} from './bitmap-font';

export {
  SpriteRenderer,
  normalizeFrameIndex,
  type DrawSpriteOptions,
} from './sprites';

export {
  CAMERA_FOLLOW_RATE,
  CAMERA_KICK_DECAY,
  CAMERA_LOOKAHEAD_FACTOR,
  CAMERA_MAX_LOOKAHEAD,
  CAMERA_MAX_SHAKE_PX,
  CAMERA_TRAUMA_DECAY_PER_SEC,
  CameraController,
} from './camera';

export { FloorBuffer } from './floor-buffer';
export {
  GlowStampCache,
  SHARED_GLOW_CACHE,
  getGlowStamp,
  snapGlowRadius,
  type GlowCanvas,
} from './glow-cache';
export { LightingPass, type DynamicLight } from './lighting';
export {
  GameRenderer,
  HELD_WEAPON_BEHIND_SIN_THRESHOLD,
  SOUTH_WALL_OCCLUSION_FOOT_OFFSET,
  clampCenteredLabelX,
  clampWorldOverlayY,
  computeBackingRenderScale,
  computeHeldWeaponAnchor,
  isSmoothMotionEnabled,
  isSouthOccludingWallTile,
  lerpPosSafe,
  shouldWallTileOccludeEntity,
  type HeldWeaponAnchor,
  type RenderInputDeviceMode,
} from './renderer';
