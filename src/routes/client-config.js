import { config } from '../config/index.js';

export function getClientConfig() {
  return {
    maxLevel: config.MAX_LEVEL,
    allowClientOverride: config.ALLOW_CLIENT_CONFIG_OVERRIDE,
    ghostsReleaseAll: config.GHOSTS_RELEASE_ALL,
    ghostDifficulty: config.GHOST_DIFFICULTY,
    ebeeMode: config.EBEE_MODE,
    allowEbeeModeOverride: config.ALLOW_CLIENT_EBEE_MODE_OVERRIDE,
    appRole: config.APP_ROLE,
    appVersion: config.APP_VERSION,
    appVariant: config.APP_VARIANT,
    appColor: config.APP_COLOR,
    liveStatsPageSize: config.LIVE_STATS_PAGE_SIZE,
    liveStatsMaxAgeSeconds: config.LIVE_STATS_MAX_AGE_SECONDS,
    simulatedUsersEnabled: config.SIMULATED_USERS_ENABLED,
  };
}
