import { createHandler, type Env } from './handler.js';

const handle = createHandler();

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env);
  },
};
