import {
  createApplicationUniversalInitializationClient,
} from '@ultrst-armada/kloks/auth';
import { getSkipoApplicationId } from './luthAuthClient.js';

/**
 * Same-origin universal initialization for the canonical Vite scaffold.
 * Discovery and configuration are served by the same-origin Kloks OAuth BFF;
 * the browser never handles Luth access tokens and every response must bind
 * to the exact application id or initialization fails closed.
 */
export const universalInitialization =
  createApplicationUniversalInitializationClient({
    appId: getSkipoApplicationId(),
  });
export default universalInitialization;
