export const PI_DURABLE_DEVICE_ENTRY = 'src/api/runs/PiDurableDeviceModule.ts';
export const PI_DURABLE_PRODUCT_WORKFLOW = '.github/workflows/pi-durable-module-product.yml';
export const PI_DURABLE_PRODUCT_MATERIAL_ROLE = 'controlled-candidate-materials';
export const PI_DURABLE_PRODUCER_KIND = 'pi-durable-module-product-production';
export const PI_DURABLE_EMITTED_MAP = 'entry-source-map.json';
export const PI_DURABLE_EMITTED_MAP_LIMIT = 8 * 1024 ** 2;

export function piDurableProductArtifactName(target: string, input: {
  sourceSha: string; runId: number; runAttempt: number;
}): string {
  return `pi-durable-module-products-${target}-${input.sourceSha}-${input.runId}-${input.runAttempt}`;
}
