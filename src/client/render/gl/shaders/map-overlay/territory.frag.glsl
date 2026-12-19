#version 300 es
precision highp float;
precision highp usampler2D;
precision highp sampler2DArray;

uniform usampler2D uTileTex;      // R16UI — tile state per cell
uniform sampler2D  uPalette;      // RGBA32F — player colors
uniform sampler2D  uPatternMeta;  // RGBA32F — 1D buffer, 1 px per owner. R=hasPattern, G=width, B=height, A=scale
uniform usampler2D uPatternData;  // R8UI    — 2D buffer, row per owner, bytes for bitmask
uniform sampler2DArray uSkinAtlas; // RGBA8 — per-skin PNG layer, tiled via REPEAT wrap
uniform usampler2D uSkinLayer;    // R8UI — 1D buffer, 1 px per owner. 0=no skin, otherwise layer+1
uniform usampler2D uSkinAnchor;   // RG16UI — 1D buffer, anchor tile (cx, cy) per owner. (0,0) = world origin
uniform int uShowPatterns;
uniform int uIsTeamMode;          // 1 = teams (tint skin by team color), 0 = FFA (raw skin colors)
const float SKIN_DIM = 1024.0;    // atlas cell size in tiles — must match SkinAtlasArray.SKIN_DIM

uniform vec2 uMapSize;
uniform int uAltView;
uniform float uStaleNukeBase;
uniform float uStaleNukeVariation;
uniform float uStaleNukeAlpha;
uniform vec3 uStaleNukeColor;
uniform uint uHighlightOwner;      // 0 = no highlight; otherwise smallID of hovered owner
uniform float uHighlightBrighten;  // hover contrast boost strength; 0 = disabled
uniform sampler2D uDefenseCoverageTex; // R8 — 1.0 = tile defended by same-owner post
uniform float uDefenseDarken;      // multiplier applied to fill on defended tiles
uniform sampler2D uBorderTex;      // RGBA8 — border flags; R > 0.25 = border tile
uniform float uSaturation;         // 1 = full color, 0 = grayscale
uniform float uTerritoryAlpha;     // absolute fill opacity; 1 = fully opaque
uniform sampler2D uAffiliation;    // RGBA8 — alt-view relation colors (row 0)
uniform float uAltFillAlpha;       // alt-view translucent fill opacity
uniform highp sampler2D uTroops;   // R8, 0 = no data, 128 = balanced
uniform highp sampler2D uPreviousTroops;
uniform vec3 uTroopShade;          // transition progress, darken, lighten (zero in classic games)

in vec2 vWorldPos;
out vec4 fragColor;

// A zero current sample is absent. New data without a previous value appears
// immediately, while existing tiles interpolate before any spatial averaging.
float troopDensityAt(ivec2 tc) {
  float cur = texelFetch(uTroops, tc, 0).r;
  if (cur == 0.0 || uTroopShade.x >= 1.0) return cur;
  float prev = texelFetch(uPreviousTroops, tc, 0).r;
  return prev > 0.0 ? mix(prev, cur, uTroopShade.x) : cur;
}

float smoothTroopDensity(ivec2 tc, uint owner) {
  float center = troopDensityAt(tc);
  if (center == 0.0) return 0.0;

  // Only direct land neighbors can contribute. Never jump over a river or
  // sample a diagonal bank. A same-owner border can still shade the interior.
  const ivec2 offsets[4] = ivec2[4](
    ivec2(-1, 0), ivec2(1, 0), ivec2(0, -1), ivec2(0, 1)
  );
  float sum = 0.5 * center;
  float weight = 0.5;
  for (int i = 0; i < 4; ++i) {
    ivec2 tap = tc + offsets[i];
    if (any(lessThan(tap, ivec2(0))) || any(greaterThanEqual(tap, ivec2(uMapSize)))) continue;
    if ((texelFetch(uTileTex, tap, 0).r & uint(OWNER_MASK)) != owner) continue;
    float neighbor = troopDensityAt(tap);
    if (neighbor == 0.0) continue;
    sum += 0.125 * neighbor;
    weight += 0.125;
  }
  return sum / weight;
}

void main() {
  ivec2 tc = ivec2(floor(vWorldPos));
  if (tc.x < 0 || tc.y < 0 || tc.x >= int(uMapSize.x) || tc.y >= int(uMapSize.y))
    discard;

  uint raw = texelFetch(uTileTex, tc, 0).r;
  uint owner = raw & uint(OWNER_MASK);
  bool fallout = (raw & (1u << FALLOUT_BIT)) != 0u;

  if (owner == 0u && !fallout) discard;

  // --- Stale-nuke ground (any fallout tile, owned or not) ---
  // Renders for owned tiles too so the player's territory color can't bleed
  // through dim/transparent spots in the fallout bloom above.
  if (fallout) {
    float h = fract(sin(float(tc.x) * 12.9898 + float(tc.y) * 78.233) * 43758.5453);
    float noise = uStaleNukeBase + h * uStaleNukeVariation;
    fragColor = vec4(uStaleNukeColor + vec3(noise), uStaleNukeAlpha);
    return;
  }

  // Alt-view: translucent fill in the owner's relation color (matches the
  // border color BorderStampPass draws in alt-view).
  if (uAltView != 0) {
    vec3 rel = texelFetch(uAffiliation, ivec2(int(owner), 0), 0).rgb;
    fragColor = vec4(rel, uAltFillAlpha);
    return;
  }

  // --- Territory fill (owned, not fallout) ---
  float u = (float(owner) + 0.5) / float(PALETTE_SIZE);
  vec4 color = texture(uPalette, vec2(u, 0.25));

  // uShowPatterns gates both skins and patterns — they're the same
  // "decorate the territory fill" feature from the user's perspective.
  uint skinLayerPlus1 =
    uShowPatterns == 1
      ? texelFetch(uSkinLayer, ivec2(int(owner), 0), 0).r
      : 0u;
  if (skinLayerPlus1 > 0u) {
    // Skin overrides pattern entirely (mutually exclusive). The image is a
    // single stamp centered at the player's spawn tile — UVs outside [0,1]
    // are treated as transparent so tiles beyond the image bounds fall back
    // to the regular palette color. (0,0) anchor sentinel = world origin.
    uvec2 anchor = texelFetch(uSkinAnchor, ivec2(int(owner), 0), 0).rg;
    vec2 anchorOffset = (anchor == uvec2(0u)) ? vec2(0.0) : vec2(anchor);

    vec2 skinUV = (vec2(tc) - anchorOffset) / vec2(SKIN_DIM) + vec2(0.5);
    vec4 skin = texture(uSkinAtlas, vec3(skinUV, float(skinLayerPlus1) - 1.0));
    bool inBounds =
      skinUV.x >= 0.0 && skinUV.x <= 1.0 &&
      skinUV.y >= 0.0 && skinUV.y <= 1.0;
    float skinAlpha = inBounds ? skin.a : 0.0;
    // Transparent (or out-of-bounds) pixels fall through to the player color;
    // opaque pixels show the skin (tinted by team color in team games).
    vec3 skinColor = (uIsTeamMode == 1) ? color.rgb * skin.rgb : skin.rgb;
    color.rgb = mix(color.rgb, skinColor, skinAlpha);
  } else if (uShowPatterns == 1) {
    vec4 meta = texelFetch(uPatternMeta, ivec2(int(owner), 0), 0);
    if (meta.r > 0.0) {
      int pWidth = int(meta.g);
      int pHeight = int(meta.b);
      int pScale = int(meta.a);

      int px = tc.x >> pScale;
      int py = tc.y >> pScale;
      int mx = ((px % pWidth) + pWidth) % pWidth;
      int my = ((py % pHeight) + pHeight) % pHeight;
      int bitIndex = my * pWidth + mx;
      int byteIndex = bitIndex >> 3;

      uint patternByte = texelFetch(uPatternData, ivec2(byteIndex, int(owner)), 0).r;
      bool isPrimary = (patternByte & (1u << uint(bitIndex & 7))) == 0u;

      if (!isPrimary) {
        color = texture(uPalette, vec2(u, 0.75));
      }
    }
  }

  // Hover highlight: boost contrast on the hovered player's tiles, pushing
  // channels away from mid-gray. uHighlightBrighten is the strength; 0 disables.
  if (uHighlightOwner != 0u && owner == uHighlightOwner && uHighlightBrighten > 0.0) {
    float contrast = 1.0 + uHighlightBrighten;
    color.rgb = clamp((color.rgb - 0.5) * contrast + 0.5, 0.0, 1.0);
  }

  // Defense bonus: darken the fill on interior tiles defended by a same-owner
  // post. Border tiles are skipped — they get the checkerboard overlay from
  // BorderStampPass instead. Coverage is tested first so the (rarer) defended
  // tiles are the only ones that pay for the extra border fetch (&& short-
  // circuits in GLSL ES 3.00; texelFetch is derivative-free so this is safe).
  if (uDefenseDarken < 0.999 &&
      texelFetch(uDefenseCoverageTex, tc, 0).r > 0.5 &&
      texelFetch(uBorderTex, tc, 0).r <= 0.25) {
    color.rgb *= uDefenseDarken;
  }

  // Adjust how saturated the fill is by blending toward its luminance.
  if (uSaturation != 1.0) {
    float luma = dot(color.rgb, vec3(0.299, 0.587, 0.114));
    color.rgb = mix(vec3(luma), color.rgb, uSaturation);
  }

  // BorderStampPass draws the opaque outline separately.
  float density = 0.0;
  if (uTroopShade.yz != vec2(0.0) && texelFetch(uBorderTex, tc, 0).r <= 0.25) {
    density = smoothTroopDensity(tc, owner);
  }
  if (density > 0.0) {
    // Three-state crisp tactical shading driven directly by the continuous field:
    // - Normal (~1.0x, byte 128): 100% pure clean palette color (zero texture noise)
    // - Fortified / Heavy (>1.25x): rich pigment + tight 4x4 orthogonal shield micro-grid
    //   with a subtle warm corner bevel (tactile fortress weave, never a muddy bruise)
    // - Weak / Exposed (<0.75x): pale hollow wash + wide 8px-pitch 45° white diagonal lines
    //   (orthogonal dark-grid vs diagonal pale-stripes — unmistakably separated at any zoom)
    float rawDelta = (max(1.0, density * 255.0) - 128.0) / 127.0;
    if (rawDelta > 0.045) {
      float heavy = clamp(uTroopShade.y, 0.0, 1.0) * smoothstep(0.045, 0.34, rawDelta);
      if (heavy > 0.0) {
        float luma = dot(color.rgb, vec3(0.299, 0.587, 0.114));
        vec3 rich = mix(vec3(luma), color.rgb, 1.0 + 0.42 * heavy);
        color.rgb = clamp(rich * (1.0 - 0.14 * heavy), 0.0, 1.0);

        int gx = tc.x & 3;
        int gy = tc.y & 3;
        if (gx == 0 || gy == 0) {
          color.rgb *= 1.0 - 0.34 * heavy;
        } else if (gx == 1 && gy == 1) {
          color.rgb = mix(color.rgb, vec3(1.0, 0.98, 0.91), 0.30 * heavy);
        }
      }
    } else if (rawDelta < -0.22) {
      float weak = clamp(uTroopShade.z, 0.0, 1.0) * smoothstep(0.22, 0.68, -rawDelta);
      if (weak > 0.0) {
        color.rgb = mix(color.rgb, vec3(0.96, 0.98, 1.0), 0.34 * weak);
        float stripe = smoothstep(0.20, 0.68, weak);
        int diag = ((tc.x - tc.y) % 10 + 10) % 10;
        if (stripe > 0.0 && diag == 0) {
          color.rgb = mix(color.rgb, vec3(1.0, 1.0, 1.0), 0.24 * stripe);
        }
      }
    }
  }

  color.a = uTerritoryAlpha;

  fragColor = color;
}
