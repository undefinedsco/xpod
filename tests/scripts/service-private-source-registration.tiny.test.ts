import {test,expect} from 'bun:test';import {createHash} from 'node:crypto';
import {readTrackedSource} from '../fixtures/independent-admission/cli17-accepted-419/frozen-metadata';
import {QLEVER_SDK_EXECUTION_GROUPS as sdk,QLEVER_SDK_CONSUMER_GROUPS as consumerSdk} from '../../scripts/lib/independent-admission/qlever-sdk-origin-policy';
import {API_CONTROLLED_DESCRIPTOR_SOURCE_GROUPS as api} from '../../scripts/lib/independent-admission/github-origin';
import current from '../../scripts/lib/independent-admission/consumer-execution-current.json';
import {sourceBindingKey as key,secondaryGitHubSourceBindingSelectors as secondary,selectGitHubSourceBindingGroup as select} from '../../scripts/lib/independent-admission/github-source-binding-groups';
import {CURRENT_CANONICAL_SOURCE_ROWS} from './source-binding-group.fixture';
const hash=(raw:Buffer)=>createHash('sha256').update(raw).digest('hex');
test('new API discriminator is an original already owned by every same-primary historical candidate',()=>{
 const group=api.at(-1)!,primary=new Map(group.selectors.map(row=>[key(row),row.sha256])),roles=secondary(api,primary);expect(roles.some(row=>row.path==='scripts/workspace-package-payload.cjs')).toBe(true);const observed=new Map(primary);
 for(const role of roles){const own=[...group.selectors,...group.secondarySelectors??[],...group.sourceBindings].filter(row=>key(row)===key(role));expect(own.length>0).toBe(true);expect(new Set(own.map(row=>row.sha256)).size).toBe(1);observed.set(key(role),own[0]!.sha256);}expect(select(api,observed)).toBe(group);for(const role of roles){const missing=new Map(observed);missing.delete(key(role));expect(()=>select(api,missing)).toThrow();}
});
