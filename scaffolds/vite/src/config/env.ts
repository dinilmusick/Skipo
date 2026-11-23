/** Ordinary Skipo applications configure only their public APP_URL.
 * Database and storage credentials belong to the Luth/Kloks/SRKL system service. */
export interface AppEnv { APP_URL: string }

export function getAppEnv(): AppEnv {
  if (typeof process === 'undefined' || !process.env?.APP_URL) {
    throw new Error('APP_URL is required for this Skipo application.');
  }
  return { APP_URL: new URL(process.env.APP_URL).toString() };
}
