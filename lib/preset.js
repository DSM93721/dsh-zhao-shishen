// Current-preset lookup for the Zhao shishen tool plugin.
//
// A session header records the preset that created the session (often the
// profile default). DSH allows a session to select another preset before its
// first turn and records that later choice as agent-preset/selected. The
// header therefore is not the current preset: read the registry's recorded
// selection first, and keep the header only as a fallback for isolated tests
// and for contexts without the agentPresets service.
//
// The tool plugin itself owns no mode: an empty/omitted `presets` filter means
// "follow whichever mode mounts me". The host mode passes explicit ids in its
// preset config when it wants the extra guard.
export function headerPreset(session) {
  const preset = session?.header?.agentPreset;
  return typeof preset === 'string' && preset.trim() ? preset.trim() : undefined;
}

function registryOf(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get('agentPresets');
      if (service) return service;
    }
  } catch {
    // Fall through to the direct service property.
  }
  try {
    return ctx?.agentPresets;
  } catch {
    return undefined;
  }
}

export function currentPreset(ctx, session) {
  const fallback = headerPreset(session);
  if (!session || typeof session !== 'object') return fallback;
  try {
    const service = registryOf(ctx);
    if (service && typeof service.presetForSession === 'function') {
      const id = service.presetForSession(session);
      if (typeof id === 'string' && id.trim()) return id.trim();
    }
  } catch {
    // A registry lookup failure must not hide the session's header preset.
  }
  return fallback;
}

export function presetResolver(ctx) {
  return (session) => currentPreset(ctx, session);
}

export function presetMatches(session, presets, resolvePreset) {
  if (!Array.isArray(presets) || presets.length === 0) return true;
  if (presets.includes('*')) return true;
  let preset;
  if (typeof resolvePreset === 'function') {
    try {
      const resolved = resolvePreset(session);
      if (typeof resolved === 'string' && resolved.trim()) preset = resolved.trim();
    } catch {
      // Fall back to the session header.
    }
  }
  if (!preset) preset = headerPreset(session);
  return typeof preset === 'string' && presets.includes(preset);
}
