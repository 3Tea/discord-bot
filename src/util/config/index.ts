export const SERVER = {
    PORT: process.env.PORT || `4263`,
    URL_API_HOST: process.env.URL_API_HOST || `http://127.0.0.1`,
    DOCS_PATH: process.env.DOCS_PATH || `documents`,
    WS_PORT: process.env.WS_PORT || `9856`,
};

export const MONGO = {
    DB_URL: process.env.DB_URL || `mongodb://localhost:27017/typescript`,
};

export const REDIS = {
    REDIS_URL: process.env.REDIS_URL || `redis://127.0.0.1:6379/4`,
    URL: process.env.REDIS_BASEURL || `127.0.0.1`,
    PORT: process.env.REDIS_PORT || `6379`,
};

export const FE_URL = process.env.FE_URL || `localhost:3000`;

export const SERVER_HD = process.env.SERVER_HD;
export const SERVER_S = process.env.SERVER_S;

export const FOOTER = {
    icon: process.env.FOOTER_ICON || undefined,
    text: process.env.FOOTER_TEXT || undefined,
};
export const APPLICATION_ID = process.env.APPLICATION_ID || "";
export const GUILD_ID = process.env.GUILD_ID || "";

export const URL_REPORT_BUG = process.env.URL_REPORT_BUG || "";

export const DEV_USER_ID = process.env.DEV_USER_ID || "";
export const SUPPORT_SERVER_LINK = process.env.SUPPORT_SERVER_LINK || "";

export const URL_HOMEPAGE = process.env.URL_HOMEPAGE ?? "";
export const URL_DISCUSSIONS = process.env.URL_DISCUSSIONS ?? "";
export const DISCORD_TOKEN = process.env.DISCORD_TOKEN ?? "";

/**
 * Enable the privileged GuildMembers gateway intent. Only set to "true" after the
 * "Server Members Intent" toggle is enabled in the Discord Developer Portal —
 * otherwise the gateway rejects login with "Used disallowed intents".
 * Required for welcome/goodbye/boost/milestone notifications and full member-list fetches.
 */
export const GUILD_MEMBERS_INTENT = process.env.ENABLE_GUILD_MEMBERS_INTENT === "true";
