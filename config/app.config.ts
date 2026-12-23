import Joi from "joi";

interface IAppConfig {
  PORT: number;
  JwtSecret: string;
  /** @deprecated Unused since refresh tokens became random values stored hashed in `sessions`. */
  RefrechToken?: string;
  /** @deprecated Unused (no server-side session middleware). */
  SecretSession?: string;
  UrlFront : string;
}

export const AppConfig: IAppConfig = {
  PORT: +process.env.PORT!,
  JwtSecret: process.env.JWT_SECRET!,
  RefrechToken: process.env.REFRECHTOKEN,
  SecretSession : process.env.SECRETSESSION,
  UrlFront : process.env.URLFRONT!
};

const SchemaValidetionConfig = Joi.object({
  JwtSecret: Joi.string().required(),
  PORT: Joi.number().integer().required(),
  // Kept optional so existing .env files still validate; no longer required.
  RefrechToken: Joi.string().optional().allow(""),
  SecretSession: Joi.string().optional().allow(""),
  UrlFront: Joi.string().required(),
});

/** HS256 secrets shorter than this can be brute-forced offline from a single token. */
export const MIN_JWT_SECRET_LENGTH = 32;

export const ValidatAppConfig = (callback: () => void) => {
     const {error} = SchemaValidetionConfig.validate(AppConfig);

     if(error) {
          throw error.message;
     }

     if (AppConfig.JwtSecret.length < MIN_JWT_SECRET_LENGTH) {
          // Not fatal (would take production down), but must be fixed: see docs/OPERATIONS.md.
          console.error(
               `[SECURITY] JWT_SECRET is shorter than ${MIN_JWT_SECRET_LENGTH} characters. ` +
               "Tokens can be forged by brute force. Generate one with: " +
               "node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\""
          );
     }

     callback();
}
