// Registry of network adapters. Each adapter implements:
//   authorizeUrl({clientId, redirectUri, state, challenge, creds}) → URL of the network's consent screen
//   exchange({clientId, clientSecret, code, redirectUri, verifier}, creds) → token object
//   accounts(token, creds) → [{id, name, url, token, extra}]: the Pages/accounts/boards the person can pick
//   publish(ctx) → {status:'published', external_id, url} | {status:'continue', state, delay, checkpoint?}
//     (checkpoint: save the state now, before a step that may be cut off, then continue)
//   optional: pkce, refreshDue(token), refresh(token, creds)
// Errors are NetworkError (server/networks/http.js).
import { facebook, instagram } from './meta.js';
import { threads } from './threads.js';
import { linkedin } from './linkedin.js';
import { youtube } from './youtube.js';
import { x } from './x.js';
import { pinterest } from './pinterest.js';

export const NETWORKS = { facebook, instagram, threads, linkedin, youtube, x, pinterest };

/** Networks in the Setup catalogue that cannot be connected yet, and why. */
export const NOT_AVAILABLE = {
  tiktok: 'TikTok connection is coming next: TikTok requires the app to show the creator and let you choose the privacy of each post, and its developer documentation was unreachable while this was built.',
};
