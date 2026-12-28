import { get } from 'vovk';

export class AdminController {
  @get()
  static getMessage() {
    return { message: 'Hello from the Admin API', subdomains: {} };
  }
}
