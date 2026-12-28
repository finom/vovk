import { get } from 'vovk';

export class RootController {
  @get()
  static getMessage() {
    return { message: 'Hello from the Root API', subdomains: {} };
  }
}
