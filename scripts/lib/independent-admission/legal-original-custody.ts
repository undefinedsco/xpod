import { officialBun142RuntimeView, assertOfficialBun142RuntimeCustody } from './legal-bun-runtime';
import { registryLegalOriginalView, assertRegistryLegalOriginalCustody } from './legal-registry-originals';
import { bunHelperOriginalView, assertBunHelperOriginalCustody } from './legal-bun-helpers';
import { assertPiDurableSdkOriginalCustody } from './pi-durable-sdk-signed-originals';
import { assertPiDurableBundleReplayCustody } from './pi-durable-bundle-replay';
/** Cache hits still require the original issuer's current custody. A JSON
 * object, copied view or caller callback can neither register nor satisfy it. */
export function assertLegalOriginalCustody(capability: unknown): void {
  if (officialBun142RuntimeView(capability)) { assertOfficialBun142RuntimeCustody(capability); return; }
  if (registryLegalOriginalView(capability)) { assertRegistryLegalOriginalCustody(capability); return; }
  if (bunHelperOriginalView(capability)) { assertBunHelperOriginalCustody(capability); return; }
  if (assertPiDurableSdkOriginalCustody(capability)) return;
  if (assertPiDurableBundleReplayCustody(capability)) return;
  throw Error('Legal original custody: unknown private capability');
}
