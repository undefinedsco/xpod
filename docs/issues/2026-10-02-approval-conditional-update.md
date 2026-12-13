# Approval decisions require fail-closed conditional writes

Observed with drizzle-solid 0.3.24 and models 0.2.59. Two clients can both
read a pending Approval and then overwrite each other's approved/rejected
terminal decision through `updateByIri`.

Reproduction: pause two decision callers after their initial pending read;
allow the approval write to complete, then release the rejection write. Both
calls succeed and the last write replaces the decision.

`claimControlRequest` is also read/update/read, not an atomic compare-and-swap.
The ORM's exact mutation API has no conditional version argument. Public
`where` rejects id/@id and `whereByIri` replaces the predicate conditions.
`UpdateBuilder.convertUpdate` generates deletion followed by an unconditional
insertion. The SPARQL transport retries HTTP 412 with a refreshed ETag and may
retry without the original precondition. Neither surface can preserve the
version the decision was made against.

Temporary shared-model adapter: GET the complete approval document as Turtle,
require a strong ETag, validate the actual subject in that same representation,
preserve unrelated triples with n3, and perform exactly one PUT using that
ETag in If-Match. Missing/weak ETags fail closed. HTTP 412 returns conflict;
there is no unconditional retry. The shell only calls this shared helper.

Server prerequisite: GET must return a correct strong representation ETag and
conditional PUT must compare and replace under one resource write lock. CSS
LockingResourceStore wraps setRepresentation in withWriteLock, including
condition validation by DataAccessorBasedStore. Deployment acceptance must
still exercise two clients against the current Gateway; a fake server or
source inspection alone does not establish live deployment behavior.

Remove this bypass when drizzle-solid exposes an exact conditional mutation
that retains the original version and never retries failed preconditions.

## Run cancellation has the same blocking gap

Desktop Task acceptance exposed a second use of the missing primitive: a Run
finisher reads a running Run, waits while updating its Session, then saves its
old full row after Stop has persisted `cancelRequestedAt`. The old save clears
the cancellation and can publish `failed` or `running` over `cancelled`.
Queued manual execution makes the start transition susceptible as well.

The installed ORM still forbids `id` in public conditional `where` and its
update compiler extracts the target id without retaining other predicates.
Its ETag retry also replaces the original version. An additional read or a
process-local mutex cannot protect independent API/runner writers.

The Run adapter therefore needs the same strong-ETag document boundary: read
state and version together, merge cancellation monotonically, preserve other
subjects in the document, and conditionally replace exactly that version.
Unlike an approval decision, a Run update may retry a conflict only after a
fresh document read and recomputing the transition against its latest state.
Run schema and serialization remain owned by models and drizzle-solid.

## Local Run status projection needs versioned confirmation

The execution device retries a projected Run state after a lost Pod response.
Reproduce by queuing `running` and then `completed`, letting the Pod persist
`completed`, and releasing a previously delayed `running` write. A second
process must confirm the stored projection version without restoring the older
state. Comparing local timestamps cannot establish which version the Pod
persisted.

The ORM still has the conditional-write gap above. Its exact document read
also hands an inline object such as Run metadata to another query for
hydration. In an isolated fixture, `findById` over a captured Turtle
representation with an inline metadata child did not return that object.
An adapter must compare the projection marker from the representation bound to
the write's ETag. Reading the marker independently through the regular
`findById` path would leave a race between hydration and the conditional write.

Reuse the existing conditional Run document boundary for the projection.
Preserve the cancellation invariant and separate confirmed versions from
pending local writes. Verify the adapter against concurrent writers and a
lost write response on both the local and Cloud Pod paths.

The local-execution adapter now patches the version marker inside the existing
Run metadata object. It derives the inline child/property from the ORM's
serializer, keeps unrelated triples as-is, and commits the marker and
lifecycle fields under the same strong ETag. The SQLite cursor stays put on a
lost response and can advance on read-back from that same Run. The adapter
requires the trusted Pod context, and an existing marker pins the device and
attempt for subsequent writes. Initialization now uses the durable dispatch
receipt. It creates the Run without the body under a conditional document
write, or attaches a matching queued Run with no active lease. The authenticated
device transport and runtime still need to invoke this operation.

## Task device adoption needs the same document version for both fields

The installed drizzle-solid 0.3.26 and Models preview still have no exact
predicate write with a caller-bound strong ETag. In a native Local Pod test,
two device contenders read the same Task document version. The existing
conditional document adapter returned HTTP 205 and 412, preserved an unrelated
Task and unknown inline RDF, and left the schedule unchanged.

Device adoption also has to replace the Task authorization binding. Separate
marker and grant writes can expose a device paired with the wrong grant.
The adapter can patch both known inline properties under one ETag. Run the
same concurrency fixture with both properties and a previously empty inline
object before using this in the Task store. The scheduler also needs a
committed occurrence claim before it uses a pre-adoption Task snapshot.

## Legacy ChatKit request reservation

A restarted Gateway previously accepted a repeated explicit request ID on an
existing Pod Thread, stored a second user message and invoked the model again.
The legacy ChatKit adapter now reserves the request against the canonical
Thread document's strong ETag before it writes a message. The reservation
stores a digest of the request input and is separate from the public Thread
response. An exact duplicate directs the caller to the existing history.
A different input under the same ID is refused. A lost reservation response
or an interrupted turn does not grant a second execution.

Thread edits preserve the reservation from the same document snapshot. Exact
HTTP writes bypass drizzle-solid's normal query-cache invalidation. Without
explicit invalidation after a title edit, the next ORM deletion can build its
DELETE from the pre-edit document and leave the new title triple behind.
Use the ORM executor's existing invalidation API after a conditional write.
