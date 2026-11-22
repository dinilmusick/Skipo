import { getLuthSession } from './auth/luthSession.js';
import { handleSkipoApplicationOAuth } from './auth/applicationOAuthBff.js';

/** Provider-neutral auth facade backed exclusively by canonical Luth sessions. */
export const LuthAuthServiceFacade = {
  id: 'auth',
  name: 'Luth Authentication',
  version: '1.0.0',
  async getSession(request: Request) {
    return getLuthSession(request);
  },
  async getCurrentUser(request: Request) {
    const session = await getLuthSession(request);
    return session?.user ?? null;
  },
  async proxyRequest(request: Request, env: Record<string, unknown> = {}) {
    return handleSkipoApplicationOAuth(request, env);
  },
};

export default LuthAuthServiceFacade;
