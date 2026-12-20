import dotenv from "dotenv";
import { cleanEnv, host, num, port, str, testOnly } from "envalid";

dotenv.config({ path: `.env.${process.env.NODE_ENV}` });

export const env = cleanEnv(process.env, {
    NODE_ENV: str({ devDefault: testOnly("test"), choices: ["development", "production", "test"] }),
    HOST: host({ devDefault: testOnly("localhost") }),
    PORT: port({ devDefault: testOnly(3000) }),
    CORS_ORIGIN: str({ devDefault: testOnly("http://localhost:3000") }),
    COMMON_RATE_LIMIT_MAX_REQUESTS: num({ devDefault: testOnly(1000) }),
    COMMON_RATE_LIMIT_WINDOW_MS: num({ devDefault: testOnly(1000) }),
    REBROWSER_PATCHES_RUNTIME_FIX_MODE: str({
        default: "alwaysIsolated",
        choices: ["addBinding", "alwaysIsolated", "enableDisable", "0"],
    }),
});

process.env.REBROWSER_PATCHES_RUNTIME_FIX_MODE = env.REBROWSER_PATCHES_RUNTIME_FIX_MODE;
