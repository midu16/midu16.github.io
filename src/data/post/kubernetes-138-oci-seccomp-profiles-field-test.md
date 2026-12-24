---
publishDate: 2026-12-24T22:15:00+01:00
title: 'Kubernetes v1.38 Seccomp Profiles From OCI Registries: An Evidence-Driven Deep Dive Into the SecurityProfileOCI Alpha (KEP-6061)'
excerpt: "Kubernetes v1.38 can pull a Pod's seccomp profile from an OCI registry through the same pull path it uses for container images: same credentials, same …"
category: 'kubernetes'
tags:
  [
    'seccomp',
    'oci',
    'kubernetes-1.38',
    'cri-o',
    'oras',
    'cosign',
    'security-profiles-operator',
    'hardening',
    'container-security',
  ]
author: 'Mihai Idu'
---

Kubernetes v1.38 can pull a Pod's seccomp profile from an OCI registry through the same pull path it uses for container images: same credentials, same registries, same signature infrastructure, same digest-pinned immutability. The feature is alpha, guarded by the `SecurityProfileOCI` feature gate, and implemented per [KEP-6061: OCI Artifact Security Profiles](https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/6061-oci-artifact-security-profiles) (SIG Node). Having tested it end to end, I consider it one of the most operationally significant additions to workload hardening in years: it closes the gap between a workload's security posture and its release lifecycle.

This article goes deeper than a hands-on review. It reconstructs the feature from primary sources — the KEP design document, the v1.38 API and CRI definitions, the CRI-O implementation, the Pod Security Admission code — and then verifies every load-bearing claim with local evidence: the upstream test artifacts dissected live from `registry.k8s.io`, their Sigstore signatures verified with cosign, a full publish/pull/mutate cycle reproduced against a local OCI registry with ORAS, and the actual profile intersection that the runtime performs, executed with the same `security-profiles-merger` release that CRI-O `release-1.38` pins. Where the shipped behavior diverges from the design document, the divergence is called out explicitly.

> **Audience:** Platform and security engineers hardening Kubernetes workloads; runtime and tooling maintainers
>
> **Evidence level:** Primary-source verification (KEP, v1.38 source, CRI proto, CRI-O branch) plus local reproduction of the registry and merge layers with real artifacts
>
> **Key versions:** Kubernetes v1.38, CRI-O `release-1.38` branch, security-profiles-merger v0.8.0, ORAS v1.5.0, cosign v2.x, skopeo 1.25.1

## Table of Content - Kubernetes v1.38 OCI seccomp profiles deep dive

- [Executive summary](#1-executive-summary)
- [Background: profile distribution before v1.38](#2-background-profile-distribution-before-v138)
- [KEP-6061 design analysis](#3-kep-6061-design-analysis)
- [The v1.38 API surface](#4-the-v138-api-surface)
- [The CRI surface](#5-the-cri-surface)
- [The OCI artifact format](#6-the-oci-artifact-format)
- [End-to-end kubelet flow and failure taxonomy](#7-end-to-end-kubelet-flow-and-failure-taxonomy)
- [Scheduling: Node Declared Features](#8-scheduling-node-declared-features)
- [Local reproduction lab](#9-local-reproduction-lab)
- [Security analysis](#10-security-analysis)
- [Gaps and limitations](#11-gaps-and-limitations)
- [Graduation timeline: alpha, beta, GA](#12-graduation-timeline-alpha-beta-ga)
- [Operational guidance for early adopters](#13-operational-guidance-for-early-adopters)
- [Conclusion](#14-conclusion)
- [TL;DR checklist](#15-tldr-checklist)
- [References and reproduction environment](#16-references-and-reproduction-environment)

## 1. Executive summary

**The feature in one paragraph.** A Pod sets `securityContext.seccompProfile.type: OCI` and pins `oci.ref` to a digest-pinned registry reference. Before creating the sandbox, the kubelet asks the container runtime to pull the profile through a new CRI RPC, `PullSecurityProfile`, using the exact credential resolution used for images (`imagePullSecrets`, service-account pull secrets, credential provider plugins). The runtime fetches the artifact — a single-layer OCI artifact whose only layer is the raw seccomp JSON — validates it (media type, single layer, 1 MiB default size cap, no `SCMP_ACT_NOTIFY`, no listener fields), and caches it by digest. At container creation the runtime computes the _effective_ profile as the intersection of the pulled artifact with a base profile (the runtime default, or a `Localhost` profile named in `oci.baseProfile`), and loads that intersection into the kernel. A registry profile can only tighten what the node already enforces, never loosen it.

**What I verified locally, and the headline findings:**

1. The upstream test artifacts at `registry.k8s.io/security-profiles-operator/seccomp-test-profiles` are exactly as specified: a 2-byte `{}` config carrying the `application/vnd.cncf.seccomp-profile.config.v1+json` media type, and a single raw-JSON layer. The `deny-chmod` tag resolves to precisely the digest the official documentation pins (`sha256:9b9d6c...26fbe6`).
2. The promoted artifacts are signed keyless by the Kubernetes release tooling identity (`krel-trust@k8s-releng-prod.iam.gserviceaccount.com`, kpromo v4.5.1) with a Rekor transparency-log entry, and verify with a stock `cosign verify` invocation.
3. Reproducing the documented ORAS push against a local registry yields a layer blob byte-identical to the upstream one (content addressing is tool-agnostic), while a tag-mutation test demonstrates the operational property that makes node drift structurally impossible: tags move, digests never do.
4. Running the actual intersection with `security-profiles-merger` v0.8.0 confirms the guardrail — and sharpens it: an allow-everything registry profile not only fails to loosen the baseline, it can produce an effective profile _stricter_ than the baseline, because intersections the merge model cannot prove are read as denial.
5. Two behavioral details that will surprise early adopters: the artifact's requested `errnoRet` (`EPERM`) loses the merge tie-break to the baseline default (`ENOSYS`/38), and artifacts published with the generic `application/vnd.unknown.config.v1+json` config type — everything SPO published before September 2026 — are rejected and must be republished once.

**The caveats that gate production adoption** (all addressed in [§11](#11-gaps-and-limitations)): cached profiles are shared across Pods on a node without per-Pod credential re-checks until beta; namespaces enforcing `baseline` or `restricted` Pod Security Standards reject `type: OCI` until new versioned checks land; containerd support is still in progress; and pre-v1.38 kubelets reached via `spec.nodeName` run such containers `Unconfined`. The last point is why the earliest possible beta is v1.41.

## 2. Background: profile distribution before v1.38

### 2.1 The three profile types, and where they fall short

Until v1.38, `seccompProfile` offered three values:

- **`Unconfined`** — no filter; unacceptable for anything security-relevant.
- **`RuntimeDefault`** — the runtime's built-in deny-by-default allowlist (CRI-O's comes from `containers/common`; containerd ships an equivalent). Solid baseline, but uniform: it cannot express workload-specific policy.
- **`Localhost`** — a JSON file on the node, under the kubelet's configured seccomp root. This is where workload-specific hardening had to live, and it is a _file distribution problem_ dressed as a security setting.

### 2.2 The distribution problem

A `Localhost` profile must exist as a file on every node that might run the Pod. Getting it there means one of three patterns, each with a well-known failure mode ([KEP-6061 motivation](https://github.com/kubernetes/enhancements/blob/master/keps/sig-node/6061-oci-artifact-security-profiles/README.md)):

| Pattern                                           | Failure mode                                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Bake profiles into node images                    | Profile versions couple to node image releases; updating one profile means rolling every node         |
| Privileged DaemonSet copying files to disk        | Race-prone: Pods can be scheduled before the profile lands; versioning is ad hoc                      |
| Security Profiles Operator (SPO) as a file syncer | Works, but drags in an operator, CRDs, RBAC and a webhook for what is, distribution-wise, a file copy |

In all three cases the profile ships on a different schedule than the workload it protects, and a node that misses the file produces a hard Pod startup failure. The security posture of a workload is effectively decoupled from its release lifecycle — the opposite of how images are handled, where the reference in the Pod spec _is_ the deployment artifact.

### 2.3 Prior art the KEP builds on

The pattern is not speculative:

- **CRI-O** has accepted seccomp OCI artifacts through pod annotations since **v1.30** — proof that runtime-side artifact pulls work in production, but with annotation semantics: no API-server validation, CRI-O-managed registry auth, invisible to `kubectl describe`, and no other runtime implements the same scheme.
- **SPO** has distributed seccomp profiles as OCI artifacts via ORAS since **v0.8.0**.

KEP-6061 promotes the pattern to a first-class Kubernetes API feature with a uniform CRI contract, and SPO's role shifts up the stack: _recording_ and composing profiles, not copying files.

## 3. KEP-6061 design analysis

### 3.1 The design space, and why the chosen design won

The KEP walks through nine alternatives. The condensed verdicts, with the reasons the KEP gives:

- **Security Profiles Operator as the mechanism** — a full operator (CRDs, RBAC, webhook) is heavy for distribution-only; the KEP ships the primitive that SPO and other tools can build on.
- **CRI-runtime-only pull (CRI-O's annotation mode)** — annotations are not validated by the API server; registry auth is managed separately from `imagePullSecrets`; runtime-specific; invisible to standard tooling.
- **Dynamic Resource Allocation (DRA)** — profiles are configuration that modifies container behavior, not allocatable hardware; DRA has no mechanism to inject security context.
- **Node Resource Interface (NRI)** — plugins operate outside the Kubernetes API — no validation, no status reporting, re-implemented credential handling.
- **Extend `PullImage` with a media-type field** — would make `PullImage` behavior conditional on a field value, harder to reason about for runtimes _and_ snapshotter proxies; profile semantics (size caps, single-layer, content validation) do not belong in the image path.
- **ConfigMap with an OCI source** — requires a controller and an extra indirection; loses the merge guarantee.
- **Kubelet-managed pull into the Localhost directory** — the kubelet deliberately has no registry client (all pulls go through the CRI); duplicates credential and mirroring logic; yields plain `Localhost` semantics with no baseline intersection.
- **Init container writing the profile to a volume** — `Localhost` profiles must live under the kubelet's seccomp root on the host, and a container cannot apply a profile to a sibling container — the pattern degrades into a DaemonSet with host access.

### 3.2 Why a dedicated CRI RPC

`PullSecurityProfile` deliberately mirrors `PullImageRequest` (`ImageSpec`, `AuthConfig`, `PodSandboxConfig`) so credential and runtime-handler flow is identical, but adds `profile_kind` so the runtime can reject an artifact of the wrong security mechanism before extracting content. The KEP's reasoning for a separate RPC: profile artifacts carry validation semantics images do not — media-type matching, seccomp JSON content validation, a 1 MiB default size cap, and single-layer enforcement. Embedding those in `PullImage` would make the image pull path conditional and complicated for snapshotter proxies, which forward `ImageService` calls (in containerd, snapshotters proxy `ImageService` to obtain registry credentials; carrying `runtime_handler` in the request keeps profile pulls on the same credential path). A dedicated RPC also leaves room to grow (`ListSecurityProfiles`, `RemoveSecurityProfile`, future kinds) without touching image pulls.

### 3.3 Key design decisions worth internalizing

- **Digest-only references.** `oci.ref` must be a fully-qualified, digest-pinned reference; tags and short names are rejected at API validation. Rolling out a new profile version means updating the digest in the Pod template — the identical workflow to updating an image digest.
- **Merge at apply time, not pull time.** `PullSecurityProfile` fetches and validates; the intersection happens in `RunPodSandbox`/`CreateContainer`. The same cached artifact can therefore be merged against different base profiles for different Pods, and baseline changes take effect without re-pulling artifacts.
- **The baseline is node-controlled.** The effective profile permits an operation only if both the artifact and the base permit it. Worst case — tampered content, compromised registry — is an effective profile equal to the node's baseline.
- **Scheduling follows the kubelet gate.** Integration with Node Declared Features (KEP-5328, GA since v1.37) keeps Pods off kubelets that do not support the feature — with deliberate, security-relevant scope limits documented in [§8](#8-scheduling-node-declared-features).

## 4. The v1.38 API surface

### 4.1 The shipped types

From `staging/src/k8s.io/api/core/v1/types.go` on `release-1.38` (trimmed to the essentials):

```go
// +union
type SeccompProfile struct {
    // type indicates which kind of seccomp profile will be applied.
    // Valid options are:
    //
    // Localhost - a profile defined in a file on the node should be used.
    // RuntimeDefault - the container runtime default profile should be used.
    // Unconfined - no profile should be applied.
    // OCI - a profile pulled from an OCI registry should be used, merged
    // with a base profile (see oci.baseProfile). Privileged containers
    // cannot use it, whether it is set on the container or inherited from
    // the pod. This is an alpha value and requires enabling the
    // SecurityProfileOCI feature gate.
    // +k8s:alpha(since: "1.38")=+k8s:required
    // +unionDiscriminator
    Type SeccompProfileType `json:"type" protobuf:"bytes,1,opt,name=type"`
    // Must be set if type is "Localhost". Must NOT be set for any other type.
    // +optional
    LocalhostProfile *string `json:"localhostProfile,omitempty"`
    // oci specifies a seccomp profile stored as an artifact in an OCI registry.
    // The container runtime merges the profile with a base profile, so the
    // effective profile permits an operation only if both permit it.
    // +featureGate=SecurityProfileOCI
    // +optional
    OCI *SecurityProfileOCI `json:"oci,omitempty"`
}

type SecurityProfileOCI struct {
    // Fully-qualified, digest-pinned OCI reference
    // (registry/repository@<algorithm>:<digest>).
    // Tags are rejected. The digest algorithm must be sha256, sha384, or
    // sha512. The maximum length is 1024 characters. Pull secrets are
    // assembled as for the container image: node credentials, service
    // account image pull secrets, and pod spec image pull secrets.
    // +k8s:maxLength=1024
    // +k8s:customValidation
    Ref string `json:"ref" protobuf:"bytes,1,opt,name=ref"`
    // baseProfile optionally names the base the runtime intersects the
    // artifact with. When omitted, the container runtime default profile
    // is the base.
    BaseProfile *SecurityProfileOCIBase `json:"baseProfile,omitempty"`
}
```

One correction to note if you read the KEP first: the design document sketches the field as `reference`, but the shipped API field is **`ref`** (the official blog's `oci.ref` is correct). The digest algorithm is not pinned to sha256 — validation accepts sha256, sha384 or sha512, parsed with `distribution/reference`, so a future algorithm migration needs no API change.

### 4.2 Validation rules

- `oci` must be set when `type: OCI`, and must not be set for any other type (union membership enforced).
- `baseProfile.type` must be `RuntimeDefault` or `Localhost` — no chaining OCI profiles, no `Unconfined` base. A `Localhost` base takes the same descending-path validation as `seccompProfile.localhostProfile`.
- Any privileged container whose effective profile (container-level falling back to Pod-level) is `OCI` is rejected at API validation, because runtimes do not apply seccomp to privileged containers.
- OCI references work at Pod level and per container; containers in one Pod can mix profile types; init, sidecar and ephemeral containers participate normally.

### 4.3 Pod Security Standards: rejection is deliberate

Pod Security Admission keeps rejecting `type: OCI` in `baseline` and `restricted` namespaces for all of alpha. The v1.38 source is unambiguous — `staging/src/k8s.io/pod-security-admission/policy/check_seccompProfile_baseline.go`:

```go
func validSeccomp(t corev1.SeccompProfileType) bool {
    return t == corev1.SeccompProfileTypeLocalhost ||
        t == corev1.SeccompProfileTypeRuntimeDefault
}
```

Both seccomp checks are allowlists (`seccompProfileBaseline_1_19`, `seccompProfileRestricted_1_25`; the restricted variant additionally exempts Windows Pods). No versioned check accepting `OCI` exists in v1.38. The reason is version skew, not oversight: both PSS levels exist to guarantee that a namespace cannot obtain an unconfined container, and an older kubelet that does not know the `OCI` type silently falls through to `Unconfined` (see [§7.4](#74-the-fail-closed-fix-that-underpins-everything)). Admitting `OCI` at the API server before every supported kubelet can reject unknown types would break exactly that guarantee. During alpha, `type: OCI` is usable in `privileged` namespaces, non-enforcing namespaces, or via exemptions.

### 4.4 Static pods and cross-registry credentials

Two operational notes from the KEP's caveats section:

- **Static pods** have no `imagePullSecrets` (there is no API server to resolve service-account secrets); credential resolution falls back to the kubelet's credential providers and node-level registry auth, as for static-pod image pulls. The mirror pod is created from the same manifest; if the API server rejects it (gate off), the static Pod still runs on the node without its mirror.
- **Profiles in a different registry than the Pod's images** require that registry's credentials to be present in the Pod's `imagePullSecrets` — the same model as image volumes (KEP-4639).

## 5. The CRI surface

### 5.1 New RPCs

From the [release-1.38 CRI proto](https://github.com/kubernetes/cri-api/blob/release-1.38/pkg/apis/runtime/v1/api.proto), on `ImageService`:

```protobuf
// PullSecurityProfile pulls a security profile from a registry and caches
// it locally. ... The returned digest-pinned reference is passed to
// RunPodSandbox or CreateContainer via SecurityProfile.oci_ref.
rpc PullSecurityProfile(PullSecurityProfileRequest) returns (PullSecurityProfileResponse) {}

// ListSecurityProfiles lists the profiles pulled with PullSecurityProfile.
rpc ListSecurityProfiles(ListSecurityProfilesRequest) returns (ListSecurityProfilesResponse) {}

// RemoveSecurityProfile removes a profile pulled with PullSecurityProfile.
// Idempotent; containers already running with the profile are not affected.
rpc RemoveSecurityProfile(RemoveSecurityProfileRequest) returns (RemoveSecurityProfileResponse) {}
```

`PullSecurityProfileRequest` mirrors `PullImageRequest` field for field — `ImageSpec image = 1` (with `image.image` holding the canonical digest-pinned reference, `user_specified_image` the reference as written, `runtime_handler` selecting the handler/snapshotter), `AuthConfig auth = 2` resolved by the kubelet exactly as for images, `PodSandboxConfig sandbox_config = 3` — plus `SecurityProfileKind profile_kind = 4` so the runtime can reject an artifact of the wrong security mechanism before extracting content: kinds the runtime does not support are rejected with gRPC `InvalidArgument` and the `SecurityProfileInvalid` well-known error. In the shipped v1.38 enum, `SecurityProfileKind` defines only `SecurityProfileKindUnspecified = 0` (rejected like an unsupported kind) and `Seccomp = 1`; the KEP sketches `AppArmor = 2` as a beta reservation, but it is not present in the release-1.38 proto — another place where the design document runs ahead of the code. The response is a single, information-dense boolean:

```protobuf
message PullSecurityProfileResponse {
    // cached is true if the profile was already present and the runtime
    // made no registry request, so the credentials of this request were
    // not checked. It is false if the registry served or verified the
    // profile for this request. The kubelet calls PullSecurityProfile on
    // every pod sync, emits pull events only for actual pulls, and labels
    // its pull duration metric with it.
    bool cached = 1;
}
```

That comment is the credential-gap section ([§10.2](#102-the-cached-profile-credential-gap)) stated in protocol form.

### 5.2 Passing profiles to sandbox and container creation

The `SecurityProfile` message (used for both seccomp and, eventually, AppArmor) gains the union member:

```protobuf
message SecurityProfile {
    enum ProfileType {
        RuntimeDefault = 0;
        Unconfined = 1;
        Localhost = 2;
        // A profile pulled with PullSecurityProfile, merged with its base
        // profile. If the profile is not present, runtimes must fail the
        // call and must not pull it. Only supported for seccomp.
        OCI = 3;
    }
    ProfileType profile_type = 1;
    string localhost_ref = 2;   // Localhost only
    string oci_ref = 3;         // OCI only; digest-pinned, as written in the pod spec
    SecurityProfileBase base_profile = 4; // optional layered base
}

message SecurityProfileBase {
    enum BaseType {
        // The container runtime default profile is used as the base.
        RuntimeDefault = 0;
        // A pre-defined profile on the node is used as the base.
        Localhost = 1;
    }
    BaseType type = 1;
    // Absolute path to the base profile on the node, same semantics as
    // SecurityProfile.localhost_ref.
    string localhost_ref = 2;
}
```

The `SecurityProfile` excerpt above follows the `release-1.38` definition (field numbers and enum values exact, comments trimmed), including the failure contract: `RunPodSandbox`/`CreateContainer` must **fail** if the profile is not present rather than pull or fall back — pull and apply are deliberately separate phases.

One more fidelity detail worth knowing: if `base_profile` is unset, the base is the runtime default profile — and because `RuntimeDefault` is the zero value of `BaseType`, runtimes must distinguish "message absent" from "set to `RuntimeDefault`". The design document sketches a `BaseTypeUnspecified` third enum value for this; the shipped proto instead documents the presence check in the field comment. It is the same pattern as the `SecurityProfileKind` enum: the KEP draft runs ahead of the shipped code.

### 5.3 Runtime feature discovery and the error taxonomy

`RuntimeService.Status` reports support through a new `RuntimeFeatures` field:

```protobuf
// seccomp_profile_oci is set to true if the runtime supports the `OCI`
// profile type in the seccomp fields of sandboxes and containers, and the
// security profile RPCs for the Seccomp kind.
bool seccomp_profile_oci = 5;
```

Well-known errors classify pull failures the same way image pulls are classified (`k8s.io/cri-api/pkg/errors`): `RegistryUnavailable` and `SignatureValidationFailed` are transient (retried with backoff — a signature can be attached to an already-published digest, and signature policy can change), while the new `SecurityProfileInvalid` is terminal (retrying cannot fix a non-seccomp artifact). One naming wart to be aware of: the proto field is `seccomp_profile_oci`, while some KEP prose refers to `security_profile_oci`; the proto is authoritative.

### 5.4 The snapshotter proxy caveat

In containerd, snapshotters proxy `ImageService` to obtain registry credentials. A proxy that has not been updated answers the new RPC with `Unimplemented`. Because `RuntimeService.Status` bypasses the proxy, the runtime can report `seccomp_profile_oci` support while the pull path does not work; the kubelet treats `Unimplemented` as a permanent error and the Pod fails with a clear reason rather than hanging. This is a real deployment consideration for containerd-based setups with snapshotter proxies, tracked in [containerd#13546](https://github.com/containerd/containerd/issues/13546).

## 6. The OCI artifact format

### 6.1 The contract

A security profile artifact is:

- An OCI image manifest whose **config media type** (or `artifactType`, when the config is empty) identifies the security mechanism. For seccomp: `application/vnd.cncf.seccomp-profile.config.v1+json`.
- **Exactly one layer** — runtimes reject zero or multiple layers. The layer blob is the raw profile document, _not_ a tar archive.
- The layer media type is not prescribed: runtimes must not require a particular one, because tooling like ORAS labels file layers `application/vnd.oci.image.layer.v1.tar` by default even when the blob is raw JSON.
- The content is the `linux.seccomp` object from the OCI runtime specification, with restrictions: no `SCMP_ACT_NOTIFY`, no listener fields, a per-syscall entry cap, and a size cap — **1 MiB by default**.

### 6.2 Why a size cap at all

Profile artifacts are pulled on the Pod startup path and parsed by the runtime on every application. The KEP argues 1 MiB is far above any sane seccomp profile (the entire deny-by-default `containers/common` profile — the baseline used throughout this article — serializes to 17 KB) while bounding both pull latency and kernel-load time. CRI-O exposes this to node administrators: `DefaultSecurityProfileMaxSize = 1024 * 1024` with an absolute bound of `maxSecurityProfileMaxSize = 64 MiB` in `pkg/config/config.go`.

### 6.3 The media-type migration trap

SPO published seccomp artifacts with the generic `application/vnd.unknown.config.v1+json` before [security-profiles-operator#3421](https://github.com/kubernetes-sigs/security-profiles-operator/pull/3421) (merged 2026-09-10) switched it to the typed media type. `PullSecurityProfile` **rejects the generic type**. If you adopted the CRI-O annotation-based mechanism early, every existing artifact must be republished once — a one-time migration. A beta criterion is registering the config media types under the IANA vendor tree.

## 7. End-to-end kubelet flow and failure taxonomy

### 7.1 The sequence

Assembling the KEP, the changelog entries and the official blog, the full flow for a Pod using `type: OCI`:

1. **API admission and validation** — digest-only `oci.ref`, union rules, `baseProfile` rules, privileged-container rejection; Pod Security Admission additionally rejects `OCI` in `baseline`/`restricted` namespaces.
2. **Scheduling** — the scheduler's `NodeDeclaredFeatures` plugin only places the Pod on nodes declaring `SecurityProfileOCI` in `status.declaredFeatures`; otherwise the Pod stays `Pending` with an event naming the missing feature.
3. **Kubelet admission** — two checks: the Node Declared Features admission check rejects with `PodFeatureUnsupported` if this kubelet's gate is off; the dedicated runtime-support handler (the same mechanism as the AppArmor admit handler) rejects with `SecurityProfileOCIUnsupported` if the runtime does not report `seccomp_profile_oci` in `RuntimeFeatures`. Both fail the Pod terminally on this node.
4. **Credential resolution** — `getPullSecretsForPod` plus the credential-provider keyring, identical to image pulls, re-resolved on every `SyncPod` (so rotated secrets are picked up without recreating the Pod).
5. **Pull** — in `SyncPod`, after secrets resolve and before the runtime manager's `SyncPod` (and before DRA preparation), the kubelet calls `PullSecurityProfile` once per unique OCI reference, on its own queue with the image puller's parallel-pull limit. Checking for a cached profile therefore never queues behind a large image download. The call is repeated on every pod sync; events and metrics are emitted only for actual fetches.
6. **Failure handling** — see the taxonomy below.
7. **Apply** — at `RunPodSandbox`/`CreateContainer`, the runtime intersects the cached artifact with the base profile (from `base_profile` in the CRI message, defaulting to the runtime's configured baseline) and loads the effective profile into the kernel. On container restarts the kubelet re-pulls the container's profile right before creating it — a failure then holds back only that container, and the rest of the Pod keeps running.
8. **Cleanup** — the kubelet removes profiles that no Pod on the node has referenced for longer than its `imageMaximumGCAge` (default zero, i.e. off — same semantics as images). Note: the KEP prose defers `ListSecurityProfiles`/`RemoveSecurityProfile` and kubelet GC to beta, but the v1.38 changelog, the shipped CRI proto, the CRI-O handlers and the official blog all confirm GC shipped with the alpha; the design document lags the implementation here.

### 7.2 Failure taxonomy

| Condition                                                                                                                            | Pod outcome                                      | Retried?                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------- |
| Registry unreachable (`RegistryUnavailable`)                                                                                         | `Pending`, `SecurityProfilePullFailed` event     | Yes, exponential backoff                                            |
| Signature validation failed (`SignatureValidationFailed`)                                                                            | `Pending`, `SecurityProfilePullFailed` event     | Yes — a signature can appear later                                  |
| Artifact rejected (`SecurityProfileInvalid`: wrong media type, multiple layers, too large, `SCMP_ACT_NOTIFY`/listener, invalid JSON) | `Failed`, reason `SecurityProfileRejected`       | No — terminal                                                       |
| Runtime lacks support (no `seccomp_profile_oci`)                                                                                     | `Failed`, reason `SecurityProfileOCIUnsupported` | No on this node                                                     |
| Kubelet gate off (bypassed scheduler)                                                                                                | `Failed`, reason `PodFeatureUnsupported`         | No on this node                                                     |
| Pre-v1.38 kubelet (bypassed scheduler)                                                                                               | Container runs **`Unconfined`**                  | n/a — see [§7.4](#74-the-fail-closed-fix-that-underpins-everything) |

The terminal-vs-transient split reuses the kubelet's existing classification of image pull errors, and the reject-instead-of-retry behavior follows the `VolumeAttachmentLimitExceeded` precedent in `SyncPod`.

### 7.3 Observability

- **Kubelet**: `SecurityProfilePulled` / `SecurityProfilePullFailed` events; the `kubelet_security_profile_pull_duration_seconds` histogram, labeled by whether the runtime served the profile from its store (`cached`) and by result.
- **CRI-O**: a `SecurityProfileMergeConstrained` warning naming what the base took away from the pulled profile, and the `container_runtime_crio_security_profile_merges_constrained_total` counter.
- **What is _not_ visible in alpha**: the effective profile itself. The digest in `oci.ref` identifies the input exactly, but the _effective_ profile (intersection result) is what users will ask about when a syscall their profile allows gets denied. Alpha answers via runtime logs and `crictl inspect` (the verbose container status shows the effective profile in the runtime spec); beta evaluates surfacing constrained dimensions or the effective profile through the CRI container status. It is deliberately not in alpha: the effective profile is computed per container and would write kilobytes into etcd on every sync.

### 7.4 The fail-closed fix that underpins everything

Before [kubernetes#141958](https://github.com/kubernetes/kubernetes/pull/141958), a kubelet silently fell through to `Unconfined` for any `seccompProfile.type` it did not know. v1.38 kubelets fail closed with `CreateContainerConfigError`. This is the linchpin of the entire graduation plan: Node Declared Features keeps scheduler-routed Pods off old kubelets, and the fail-closed fix makes v1.38+ kubelets safe — but a Pod bound directly via `spec.nodeName` to a pre-v1.38 kubelet, or an ephemeral container with an `OCI` profile added to a Pod already running on one, still runs `Unconfined`. That residual exposure is why the beta floor is v1.41 ([§12](#12-graduation-timeline-alpha-beta-ga)) and why the alpha gate should only be enabled on clusters whose kubelets are all v1.38+.

## 8. Scheduling: Node Declared Features

[Node Declared Features](https://kubernetes.io/docs/concepts/scheduling-eviction/node-declared-features/) (KEP-5328, GA since v1.37) is the mechanism that makes heterogeneous clusters safe:

- The kubelet lists `SecurityProfileOCI` in `node.status.declaredFeatures` **when its feature gate is enabled** — and only then. Declared features must be derivable from feature gates and static kubelet configuration alone, so that cluster autoscalers can predict them for nodes that do not exist yet.
- **CRI runtime support is deliberately _not_ part of the declaration.** This is a subtlety worth internalizing: a node with the kubelet gate on but a runtime without support _does_ attract these Pods, and fails them at kubelet admission with `SecurityProfileOCIUnsupported`. The scheduler filter covers the kubelet dimension; the admission handler covers the runtime dimension.
- The scheduler infers the requirement from any `seccompProfile.type: OCI` in the Pod spec (Pod, containers, init containers) and filters out non-declaring nodes.
- The framework's `NodeDeclaredFeatureValidator` admission check enforces the same rule for Pods that bypass the scheduler — but only on kubelets v1.38+, whose shared feature library knows the feature. A pre-1.38 kubelet infers nothing and admits, which is the `nodeName` trap of [§7.4](#74-the-fail-closed-fix-that-underpins-everything).
- The feature sets `MaxVersion` to the GA release plus supported kubelet skew, as the framework requires.

## 9. Local reproduction lab

Everything in this section was executed locally against real, upstream artifacts. The lab reconstructs the registry and merge layers of the feature exactly as they run in production; the cluster layer (kubelet scheduling and admission) is covered by the source-level evidence in [§7–8](#7-end-to-end-kubelet-flow-and-failure-taxonomy).

### 9.0 Environment

| Component                      | Version                                        | Role                                                      |
| ------------------------------ | ---------------------------------------------- | --------------------------------------------------------- |
| skopeo                         | 1.25.1                                         | registry inspection, OCI layout export                    |
| podman                         | 6.2.1                                          | local `registry:2` container                              |
| ORAS                           | v1.5.0                                         | artifact push/pull (the tool the official docs use)       |
| cosign                         | v2.x                                           | signature verification                                    |
| spm (security-profiles-merger) | v0.8.0                                         | the exact merge library release CRI-O `release-1.38` pins |
| baseline profile               | `containers/common` `pkg/seccomp/seccomp.json` | the deny-by-default RuntimeDefault-family profile         |

### 9.1 Step 1 — dissect the upstream test artifacts

The promoter publishes four fixtures to `registry.k8s.io/security-profiles-operator/seccomp-test-profiles`: `deny-chmod`, `permissive`, `invalid`, `oversized`. First, a sanity check that the `deny-chmod` tag resolves to exactly the digest the official example pins:

```console
$ skopeo inspect --raw \
    docker://registry.k8s.io/security-profiles-operator/seccomp-test-profiles:deny-chmod \
  | sha256sum
9b9d6cb98e5c58448c341628db6b20e7c4866abc53fbd5e1f5a938739b26fbe6  -
```

The other three tags resolve, respectively, to `sha256:e7279f26...` (`permissive`), `sha256:9dcf79f9...` (`invalid`) and `sha256:49e08cf9...` (`oversized`). Exporting `deny-chmod` to an OCI layout with `skopeo copy` and reading the manifest:

```json
{
  "schemaVersion": 2,
  "mediaType": "application/vnd.oci.image.manifest.v1+json",
  "artifactType": "application/vnd.cncf.seccomp-profile.config.v1+json",
  "config": {
    "mediaType": "application/vnd.cncf.seccomp-profile.config.v1+json",
    "digest": "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    "size": 2
  },
  "layers": [
    {
      "mediaType": "application/json",
      "digest": "sha256:9aa7ef48d3bc4dcac5f77516256072ca2b2b0d022829ed9de33e8da305bd3657",
      "size": 175,
      "annotations": { "org.opencontainers.image.title": "profile.json" }
    }
  ],
  "annotations": { "org.opencontainers.image.created": "2026-09-10T12:31:30Z" }
}
```

Three observations that match the [§6](#6-the-oci-artifact-format) contract exactly:

1. The config blob is `{}` — 2 bytes; `sha256:44136fa3...` is the well-known digest of that string. The _media type_ is the type tag; the bytes are irrelevant.
2. `artifactType` and the config media type agree — the promoter sets both, while ORAS sets only the config media type (see 9.3). Both forms are legal; CRI-O's `artifactType()` helper reads one or the other.
3. One layer, raw JSON, 175 bytes. Its content:

```json
{
  "defaultAction": "SCMP_ACT_ALLOW",
  "syscalls": [
    {
      "names": ["chmod", "fchmod", "fchmodat"],
      "action": "SCMP_ACT_ERRNO",
      "errnoRet": 1
    }
  ]
}
```

The other fixtures encode the rejection cases: `invalid` is an 181-byte layer using `SCMP_ACT_NOTIFY` plus a `listenerPath` (both forbidden in artifacts); `oversized` is a 2,148,979-byte layer stuffed with `syscall_that_does_not_exist_N` names — roughly double the 1 MiB cap; `permissive` is a 40-byte `{"defaultAction":"SCMP_ACT_ALLOW"}` used for the guardrail test in 9.7. All four carry the typed config media type.

### 9.2 Step 2 — verify the promoter's signature

The KEP states the promoter "signs the promoted copies". Verifying that claim: a cosign signature exists as a `.sig` tag in the same repository (`cosign triangulate` computes the reference), and it verifies keyless against the Kubernetes release-tooling identity:

```console
$ cosign verify \
    --certificate-identity-regexp '^krel-trust@k8s-releng-prod\.iam\.gserviceaccount\.com$' \
    --certificate-oidc-issuer-regexp '^https://accounts\.google\.com$' \
    registry.k8s.io/security-profiles-operator/seccomp-test-profiles@sha256:9b9d6c...26fbe6

Verification for registry.k8s.io/security-profiles-operator/seccomp-test-profiles@sha256:9b9d...26fbe6 --
The following checks were performed on each of these signatures:
  - The cosign claims were validated
  - Existence of the claims in the transparency log was verified offline
  - The code-signing certificate was verified using trusted certificate authority certificates
```

The bundle carries a Rekor entry (log index `2786616574`, integrated 2026-09-10 19:50:33 UTC — matching the promote date) and was produced by `kpromo` v4.5.1. On the consuming side this means CRI-O's existing signature policy (`/etc/containers/policy.json`, with optional per-namespace overrides via `SignaturePolicyDir`) can gate profile pulls with the same trust policy as images — one provenance control for both artifact kinds.

### 9.3 Step 3 — publish a profile with ORAS

The official publishing command, reproduced verbatim against a local registry (`podman run -d -p 127.0.0.1:5000:5000 registry:2`; `--plain-http` is the only local-dev addition):

```console
$ oras push --plain-http --image-spec v1.0 \
    127.0.0.1:5000/profiles/app-hardening:v1 \
    --config /dev/null:application/vnd.cncf.seccomp-profile.config.v1+json \
    app-deny-chmod.json:application/json
Uploading 9aa7ef48d3bc app-deny-chmod.json
Uploading e3b0c44298fc application/vnd.cncf.seccomp-profile.config.v1+json
Pushed [registry] 127.0.0.1:5000/profiles/app-hardening:v1
ArtifactType: application/vnd.cncf.seccomp-profile.config.v1+json
Digest: sha256:62c165458c97852c0b03950383c3b71a923a6ac8fc0c51609240f4223fdfdedd
```

Two facts fall out of this output:

- **The layer digest `9aa7ef48...` is byte-identical to the upstream fixture's layer.** I pushed the same 175-byte JSON; content addressing does not care that mine went through ORAS and theirs through the promoter.
- **The manifest digest differs from upstream's** (`62c16545...` vs `9b9d6c...`) because `--config /dev/null` produces a 0-byte config blob (`e3b0c442...` is the digest of the empty string) while the promoter used the 2-byte `{}`. Harmless — the runtime matches the media type, not the config bytes — but a good illustration of why "same profile" does not mean "same digest".

An `oras pull` round-trip is byte-identical to the source file (`sha256` both `9aa7ef48...`), and `spoc push` produces the same artifact shape. Note the ORAS-pushed manifest omits the top-level `artifactType` field (the CLI prints it derived from the config media type); CRI-O accepts either form.

### 9.4 Step 4 — tags drift, digests don't

The operational core of the feature is that a Pod pins content, not a pointer. To demonstrate, I pushed a second version of the profile (adding `fchmodat2` to the deny list) **under the same tag**, then pulled by old digest and by tag:

```console
$ oras push ... 127.0.0.1:5000/profiles/app-hardening:v1 ...    # now 4 syscalls
Digest: sha256:0742f76cd58ce9fbbee493d0a3f7c74c2a1ad84db72586daf81e85165144dc42

$ oras pull ... 127.0.0.1:5000/profiles/app-hardening@sha256:62c165458c97...
  -> profile denies ["chmod", "fchmod", "fchmodat"]

$ oras pull ... 127.0.0.1:5000/profiles/app-hardening:v1
  -> profile denies ["chmod", "fchmod", "fchmodat", "fchmodat2"]
```

The tag moved; the digest did not. A Pod pinned to `@sha256:62c16545...` keeps serving the exact profile it was rolled out with, on every node, indefinitely; the next rollout changes the digest in the Pod template — the same workflow as an image digest bump. Rollback is a revert to a previous digest because the old content remains addressable. This is the precise mechanism by which the "missing file / wrong file on the node" outage class disappears: there is no node-local state to drift.

### 9.5 Step 5 — the media-type rules, probed

Pushing the same content with the generic config type shows what the runtime must reject:

```console
$ oras push ... --config /dev/null:application/vnd.unknown.config.v1+json ...
Digest: sha256:6570e316ecf10b08ccea03f54aec284201585458849b8ec3e815698be2b82893

$ skopeo inspect --tls-verify=false --raw docker://127.0.0.1:5000/profiles/legacy-generic:v1 \
    | jq -c '{config: .config.mediaType, artifactType: (.artifactType // "NOT SET")}'
{"config":"application/vnd.unknown.config.v1+json","artifactType":"NOT SET"}
```

The artifact is a perfectly valid OCI artifact — and `PullSecurityProfile` still rejects it, because the config media type does not identify a seccomp profile. This is exactly the trap awaiting pre-September-2026 SPO artifacts ([§6.3](#63-the-media-type-migration-trap)): republish once, with the typed config, and pin the new digest.

### 9.6 Step 6 — reproduce the intersection

The merge is performed by [security-profiles-merger](https://github.com/kubernetes-sigs/security-profiles-merger) (`sigs.k8s.io/security-profiles-merger`, a SIG Node subproject; CRI-O's `release-1.38` branch pins v0.8.0). It ships a CLI, `spm`, that runs the exact library functions the runtime calls, with the runtime flow documented in its CLI guide. Using the `containers/common` profile as the baseline (`SCMP_ACT_ERRNO` default, 40 syscall groups — the RuntimeDefault family CRI-O uses):

```console
$ spm validate --type seccomp --baseline --quiet --arch SCMP_ARCH_X86_64 runtime-default.json
$ spm merge --type seccomp --strategy intersect --validate default,artifact \
    --arch SCMP_ARCH_X86_64 --output effective.json \
    runtime-default.json deny-chmod.json
```

The effective profile:

- keeps `defaultAction: SCMP_ACT_ERRNO` (the baseline's deny-by-default shape, not the artifact's allow-by-default),
- contains a **403-syscall unconditional allow group**, a **39-syscall explicit deny group** — `chmod`, `fchmod`, `fchmodat` included, exactly as the artifact requested — and **five conditional allows**, all for `personality(persona)` with `SCMP_CMP_EQ` argument filters, the arg-filtered clauses that provably survive an intersection,
- and — the surprise — fails the denied `chmod` family with **`errnoRet` 38 (`ENOSYS`), not the artifact's requested `EPERM` (1)**. Input order decides seccomp tie-breaks, the baseline comes first, and its default errno wins. Application error handling must not assume the artifact's errno survives the merge.

(For fidelity: spm validates the baseline in `default` mode and tolerates legacy fields with a warning — the raw `containers/common` profile carries `defaultErrno`, `archMap`, `comment`/`includes`/`excludes` fields that strict artifact mode would reject. CRI-O's own path restates its baseline through the `safeShape` function in `internal/config/seccomp/baseline.go`, documented with its known behavioral deltas — e.g. `clone` with a namespace flag failing with the default errno instead of `EPERM` — before handing it to the same merge.)

### 9.7 Step 7 — try to loosen the baseline

The guardrail test: intersect the baseline with the upstream `permissive` fixture — `{"defaultAction":"SCMP_ACT_ALLOW"}`, allow absolutely everything. If a registry profile could loosen anything, this one would:

```console
$ spm merge --type seccomp --strategy intersect --validate default,artifact \
    --arch SCMP_ARCH_X86_64 --output effective-permissive.json \
    runtime-default.json permissive.json
```

Results:

- `defaultAction` stays `SCMP_ACT_ERRNO`; `chmod` stays denied; the allow-list stays bounded by the baseline. Nothing was loosened.
- Comparing per-syscall policy against the plain baseline, the intersection came out **stricter in places**: the baseline's arg-filtered `perf_event_open` allow could not be proven against a default-allow profile and was read as denial. (Explicit `ERRNO` entries for `acct`, `bpf`, `chroot` and peers were folded into the default action — no behavior change, since the default already denies them.)

The evaluation model is explicit in the CRI-O source: _"an intersection reads any other set as its most restrictive action and so denies the syscall."_ The guardrail therefore holds in the strongest possible form: worst case — a tampered profile, a compromised registry — the effective profile equals or is stricter than the node's baseline, never looser. CRI-O surfaces the constraint per-container via its `SecurityProfileMergeConstrained` warning and the `container_runtime_crio_security_profile_merges_constrained_total` counter.

### 9.8 Step 8 — invalid content fails closed

Running the upstream `invalid` fixture through the artifact-grade validation that executes on the runtime's pull path:

```console
$ spm validate --type seccomp --artifact --arch SCMP_ARCH_X86_64 invalid-profile.json
error: invalid-profile.json: syscalls[0].action: SCMP_ACT_NOTIFY is not allowed
error: invalid-profile.json: listenerPath: listener settings are not allowed
```

Both errors are terminal from the kubelet's perspective (`SecurityProfileInvalid` → Pod `Failed` with `SecurityProfileRejected`), matching the KEP's test plan, which additionally requires runtimes to reject multiple layers, oversized artifacts, and artifacts whose config media type does not match the requested `profile_kind`.

## 10. Security analysis

### 10.1 Threat model

| Threat                                    | Outcome                                                                                   | Mechanism                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Tampered or hostile profile content       | Bounded at the node baseline                                                              | Intersection merge; a registry profile can only tighten         |
| Registry compromise                       | Cannot serve different content for a pinned digest; tags are irrelevant (digest-only API) | Content addressing; `oci.ref` validation                        |
| Registry outage                           | Pods cannot start unless the profile is cached — same trade-off as images                 | Documented drawback; cache-by-digest softens it                 |
| Oversized or malformed artifact           | Rejected at pull; terminal Pod failure                                                    | 1 MiB default cap; content validation; `SecurityProfileInvalid` |
| `SCMP_ACT_NOTIFY` / listener abuse        | Rejected at pull                                                                          | Artifact validation rules                                       |
| Cross-Pod cache reuse without credentials | Bounded: existence probe only                                                             | See [§10.2](#102-the-cached-profile-credential-gap)             |
| Profile content exposure to containers    | None — applied to the kernel, never mounted or readable                                   | Merge-at-apply model                                            |
| Unbounded artifact-store growth           | GC after `imageMaximumGCAge` (off by default); store capped per-artifact at 1 MiB         | Kubelet GC; size caps                                           |

### 10.2 The cached-profile credential gap

`PullSecurityProfile` has pull-if-not-present semantics: when the digest-pinned reference is already present, the runtime makes no registry request, so the credentials of the requesting Pod are not checked — the response's `cached` flag exists precisely to label this. A second Pod on the same node referencing the same digest reuses the cached profile even if it holds no credentials for that registry. This mirrors the image-pull gap that KEP-2535 closes for images (per-reference credential records plus re-verification), and the KEP is explicit about the exposure:

- Profile _content_ is never exposed to the container (applied to the kernel at container creation), and applying it can only restrict the Pod's own syscalls.
- What leaks is _existence_: an author who already knows a private reference can probe whether it is cached on a node by referencing it without credentials.
- Organizations that rely on registry RBAC to govern _who may attach which profile_ are exposed until beta, when profile pulls integrate with the pull manager under the `imagePullCredentialsVerificationPolicy` mechanism — forcing the runtime to resolve the manifest against the registry before reusing local content.

### 10.3 Provenance controls

Three complementary layers, all node- or cluster-admin controlled:

1. **Signature verification at the runtime** — the same infrastructure as images: CRI-O verifies against `/etc/containers/policy.json` with optional per-namespace overrides via `SignaturePolicyDir`. Failure surfaces as a pod event (`SignatureValidationFailed`, transient).
2. **Baseline intersection** — controls _what_ a profile may do, regardless of source ([§9.7](#97-step-7--try-to-loosen-the-baseline)).
3. **Admission policy** — `oci.ref` is part of the Pod spec, so webhooks (Kyverno, OPA/Gatekeeper) can constrain it: "only profiles from `registry.internal.example.com/approved-profiles/`", or "require the `agentic-baseline.json` base profile in the `agentic` namespace" — the KEP's own example of layered enforcement for a workload class.

## 11. Gaps and limitations

Each gap below is stated with its evidence and its remediation path.

**⚠️ No per-Pod credential check on cached profiles.** Detailed in [§10.2](#102-the-cached-profile-credential-gap). Seccomp profiles are not secrets, and the exposure is bounded to an existence probe — but if your organization's model uses registry RBAC to control profile _attachment_, the guarantee you think you have does not exist until beta. Beta integrates the pull manager and `imagePullCredentialsVerificationPolicy`.

**⚠️ Pod Security Standards reject `type: OCI`.** Verified in the v1.38 source ([§4.3](#43-pod-security-standards-rejection-is-deliberate)). Until new versioned checks accept `OCI`, the feature is unusable in `baseline`/`restricted` namespaces without an exemption — a non-starter for locked-down multi-tenant clusters. The fix depends on the fail-closed floor ([§12](#12-graduation-timeline-alpha-beta-ga)), not on mere implementation work.

**⚠️ Runtime fragmentation, and the `nodeName` trap.** CRI-O's implementation ([cri-o#10382](https://github.com/cri-o/cri-o/pull/10382), merged 2026-11-16) is complete on the `release-1.38` branch — I verified `server/security_profile.go` (all three RPC handlers), the `internal/securityprofile` store/cache/policy, and the `test/security_profile_oci.bats` integration tests. However, as of this writing (2026-12-24) **no CRI-O v1.38.0 release artifacts are published**: GitHub releases top out at v1.37.5, `quay.io/crio/crio:v1.38.0` does not exist, and there is no `kindest/node:v1.38` for kind-based testing either. containerd support is still in design ([containerd#14517](https://github.com/containerd/containerd/pull/14517), tracked in [#13546](https://github.com/containerd/containerd/issues/13546)), with the snapshotter-proxy caveat of [§5.4](#54-the-snapshotter-proxy-caveat). Meanwhile the scheduler's declared-features filter only covers kubelet-gate support — a Pod bound with `spec.nodeName` to a pre-v1.38 kubelet, or gaining an `OCI`-profiled ephemeral container on one, runs `Unconfined`.

**⚠️ Seccomp only (for now).** AppArmor is a beta deliverable: the `AppArmor` kind is already reserved in the CRI enum, the merge library's interface is designed for it (capabilities, filesystem permissions, network rules, landlock accommodated), but the structured artifact format and the runtime render/load/unload path are still being settled. Privileged containers are out of scope by design. Two further alpha warts worth knowing: the effective profile is not yet visible through the API ([§7.3](#73-observability)), and the KEP's own prose lags the shipped GC behavior ([§7.1](#71-the-sequence), step 8).

## 12. Graduation timeline: alpha, beta, GA

**Alpha (v1.38, shipped).** API + CRI + kubelet behind the `SecurityProfileOCI` gate (off by default; must be enabled on both the API server and the kubelet):

```yaml
# kubelet configuration
featureGates:
  SecurityProfileOCI: true
```

```console
kube-apiserver --feature-gates=SecurityProfileOCI=true ...
```

Alpha criteria met: the RPCs, the runtime feature, the `SecurityProfileInvalid` error, the admission handler, Node Declared Features integration, the merge library (`sigs.k8s.io/security-profiles-merger` v0.4.1+), at least one implementing runtime (CRI-O), and promoted, signed test artifacts on `registry.k8s.io`.

**Beta (v1.41 at the earliest).** The hard prerequisite: the fail-closed fix (#141958, shipped in 1.38.0) must be in the `.0` release of the oldest supported kubelet minor — since a cluster may legitimately run kubelet `1.y-3.0`, a backport in a later patch does not help. The fix landing in `1.38.0` makes **v1.41** the earliest possible beta. The beta work list:

- gate on by default, PSS `baseline`/`restricted` versioned checks accepting `OCI`;
- per-Pod credential verification on cached profiles (KEP-2535 integration);
- AppArmor support end to end;
- `ListSecurityProfiles`/`RemoveSecurityProfile`-driven GC (already shipped with the alpha) and IANA registration of the config media types;
- merge library adopted by both CRI-O and containerd; production support in one runtime and a release candidate in the other;
- merge constraints surfaced through the CRI so the kubelet can emit events, and evaluation of effective-profile reporting in container status.

**GA.** Requires conformance coverage, a flake-free two-week e2e window, PRR approval and user-facing documentation — none of which have dates yet.

**Rollback semantics.** Disabling the gate prevents _new_ `OCI`-profiled Pods from being created; running containers are unaffected until the kubelet restarts with the gate off, at which point admission re-checks mark such Pods `Failed` and their controllers attempt replacement — which fails unless the workloads were migrated to another profile type first. Workloads neither run unconfined nor silently fall back to `RuntimeDefault`; they fail visibly.

## 13. Operational guidance for early adopters

A pragmatic checklist for enabling the alpha safely today:

1. **All kubelets v1.38+ before flipping the gate.** The `nodeName`/ephemeral-container exposure ([§7.4](#74-the-fail-closed-fix-that-underpins-everything)) is otherwise live. The KEP's own advice is to treat this as a hard precondition.
2. **Run CRI-O built from `release-1.38`** (or wait for the v1.38.x release artifacts, imminent at the time of writing). containerd cannot serve these Pods yet — but with the gate on, containerd nodes _will_ attract and then terminally reject them (`SecurityProfileOCIUnsupported`) unless you taint or label accordingly.
3. **Pin digests, never tags** — enforced by validation anyway, so make your CI emit the digest. Treat profile publication exactly like image publication: sign it (`cosign`), mirror it, and let the runtime's `policy.json` verify it.
4. **Republish any legacy SPO artifacts** still carrying `application/vnd.unknown.config.v1+json` ([§6.3](#63-the-media-type-migration-trap)).
5. **Size your profiles honestly.** If a profile legitimately approaches 1 MiB, it is almost certainly wrong; the runtime's node-configurable ceiling (`DefaultSecurityProfileMaxSize`, bounded at 64 MiB) is a guardrail, not a target.
6. **Watch the right signals**: `kubelet_security_profile_pull_duration_seconds` (with the `cached` label — a high cached ratio is healthy; a rising uncached ratio means digest churn), `SecurityProfilePulled`/`SecurityProfilePullFailed` events, CRI-O's `container_runtime_crio_security_profile_merges_constrained_total` (a spike means the baseline is fighting your artifacts — investigate, do not raise the baseline).
7. **Expect `ENOSYS`, not `EPERM`**, from profiles whose `errnoRet` loses the merge tie-break ([§9.6](#96-step-6--reproduce-the-intersection)), and expect arg-filtered baseline allows to tighten under default-allow artifacts ([§9.7](#97-step-7--try-to-loosen-the-baseline)).
8. **Mind PSS**: `type: OCI` only in `privileged`, non-enforcing or exempted namespaces during alpha.
9. **Static pods** pull with node credentials only ([§4.4](#44-static-pods-and-cross-registry-credentials)) — plan registry auth accordingly.
10. **GC is off by default**: set `imageMaximumGCAge` if Pods with distinct profile digests are churny, or monitor the runtime's artifact store (CRI-O: the `artifacts` directory under the storage root).

## 14. Conclusion

Even in alpha, OCI-based seccomp distribution closes the biggest operational gap in workload hardening — lifecycle coupling — and does so with mechanics that are difficult to fault: digest-pinned references (sha256/384/512, tags rejected), content-addressed storage that makes node drift structurally impossible, promoter-grade signatures verifiable through the same cosign flow as images, a dedicated CRI pull path that cannot stall behind image pulls, and a merge model whose worst case for a hostile registry is the node's own baseline.

The deeper I dug, the more I appreciated the sequencing discipline: the feature's graduation is not gated on marketing milestones but on a single, verifiable property — _no supported kubelet can be tricked into running unconfined_ — which is exactly what a security feature's rollout plan should look like. The genuine gaps (cached-profile credentials, PSS acceptance, containerd support, AppArmor) are known, scoped, and assigned to beta.

Once containerd lands, PSS accepts `type: OCI`, and per-Pod cache auth is sorted out, this has a real shot at retiring a lot of DaemonSet glue code — and the Security Profiles Operator's file-syncing role shrinks to the part it was always best at: _recording_ profiles, not distributing them. Have you had a chance to test KEP-6061 yet, or are you holding off until beta / containerd catches up? Given that CRI-O v1.38.0 binaries were still unpublished at the time of writing, waiting a couple of weeks for the runtime artifacts is the pragmatic call — the registry and merge layers, as demonstrated above, are already fully reproducible today.

## 15. TL;DR checklist

- **What it is:** v1.38 alpha (`SecurityProfileOCI` gate, API server + kubelet): `seccompProfile.type: OCI` + digest-pinned `oci.ref`, optional `oci.baseProfile` (`RuntimeDefault`/`Localhost`), privileged containers excluded.
- **Artifact contract:** single raw-JSON layer, config media type `application/vnd.cncf.seccomp-profile.config.v1+json` (or matching `artifactType`), 1 MiB default cap, no `SCMP_ACT_NOTIFY`/listener, exactly one layer, generic `vnd.unknown` configs rejected. Publish with `oras push` or `spoc push`.
- **Flow:** scheduler filters on `status.declaredFeatures` (kubelet gate only — runtime support is checked at kubelet admission) → kubelet resolves image-style credentials → `PullSecurityProfile` on a dedicated queue → runtime caches by digest → intersection with the base at container creation → GC after `imageMaximumGCAge` (default off).
- **Failure modes:** `SecurityProfilePullFailed` (transient: registry, signatures — retried with backoff) vs `SecurityProfileRejected` / `SecurityProfileOCIUnsupported` / `PodFeatureUnsupported` (terminal); pre-1.38 kubelets via `nodeName` still mean `Unconfined`.
- **Verified locally:** upstream digest matches the documented example; signatures verify against `krel-trust@k8s-releng-prod` with Rekor evidence; tags drift while digests don't; intersections tighten (never loosen), with `errnoRet` tie-breaks going to the baseline (`ENOSYS` over `EPERM`).
- **Beta (v1.41 floor) brings:** PSS acceptance, per-Pod credential verification, AppArmor, containerd, IANA media-type registration, effective-profile visibility.
- **Enable safely only if:** every kubelet is v1.38+, the runtime is CRI-O `release-1.38`+, profiles are digest-pinned and signed, and PSS-exempt namespaces are deliberate.

## 16. References and reproduction environment

**Primary sources**

- [KEP-6061: OCI Artifact Security Profiles](https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/6061-oci-artifact-security-profiles) — SIG Node design document (motivation, API/CRI changes, kubelet behavior, merging, artifact format, version skew, PRR questionnaire, alternatives)
- [Kubernetes v1.38: Seccomp profiles from OCI registries (alpha)](https://kubernetes.io/blog/2026/12/22/kubernetes-v1-38-seccomp-profiles-from-oci-registries-alpha/) — official blog post by Sascha Grunert, 2026-12-22
- v1.38 changelog entries: [kubernetes#142511](https://github.com/kubernetes/kubernetes/pull/142511) (Pod API), [kubernetes#142509](https://github.com/kubernetes/kubernetes/pull/142509) (CRI API), [kubernetes#142515](https://github.com/kubernetes/kubernetes/pull/142515) (kubelet pull, GC, metric), [kubernetes#141958](https://github.com/kubernetes/kubernetes/pull/141958) (fail-closed fix for unknown profile types)
- v1.38 source, verified on `release-1.38`: `staging/src/k8s.io/api/core/v1/types.go` (`SeccompProfile`, `SecurityProfileOCI`, `SecurityProfileOCIBase`); `staging/src/k8s.io/pod-security-admission/policy/check_seccompProfile_baseline.go` and `check_seccompProfile_restricted.go`; [CRI API v1 proto](https://github.com/kubernetes/cri-api/blob/release-1.38/pkg/apis/runtime/v1/api.proto) (`PullSecurityProfile*`, `SecurityProfile`, `SecurityProfileBase`, `RuntimeFeatures.seccomp_profile_oci`)
- CRI-O `release-1.38` branch: `server/security_profile.go`, `internal/securityprofile/{securityprofile,store,cache,policy}.go`, `internal/config/seccomp/{baseline,oci_profiles}.go`, `pkg/config/config.go` (`DefaultSecurityProfileMaxSize`); implementation PR [cri-o#10382](https://github.com/cri-o/cri-o/pull/10382), annotation-era tracking [cri-o#10037](https://github.com/cri-o/cri-o/issues/10037)
- [security-profiles-merger](https://github.com/kubernetes-sigs/security-profiles-merger) v0.8.0 (released 2026-11-24; CLI `spm`, docs at `docs/cli.md`); baseline profile from [containers/common](https://github.com/containers/common) `pkg/seccomp/seccomp.json`
- [Node Declared Features](https://kubernetes.io/docs/concepts/scheduling-eviction/node-declared-features/) (KEP-5328, GA v1.37) and [Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/)
- containerd status: [containerd#13546](https://github.com/containerd/containerd/issues/13546) (tracking), [containerd#14517](https://github.com/containerd/containerd/pull/14517) (design PR)
- [Security Profiles Operator](https://github.com/kubernetes-sigs/security-profiles-operator) — ORAS-based distribution since v0.8.0; [spo#3421](https://github.com/kubernetes-sigs/security-profiles-operator/pull/3421) switched publishing to the typed config media type (2026-09-10)
- Upstream artifacts: `registry.k8s.io/security-profiles-operator/seccomp-test-profiles` — tags `deny-chmod` (`sha256:9b9d6c...26fbe6`), `permissive` (`sha256:e7279f...`), `invalid` (`sha256:9dcf79...`), `oversized` (`sha256:49e08c...`), promoted and signed 2026-09-10

**Reproduction environment** — Fedora-family host (kernel 7.3.x), skopeo 1.25.1, podman 6.2.1, ORAS v1.5.0, cosign v2.x, `spm` v0.8.0 (release binary), local `registry:2` on `127.0.0.1:5000`, baseline profile from `containers/common` `pkg/seccomp/seccomp.json`. All commands in [§9](#9-local-reproduction-lab) are reproducible as written; registry-interaction commands use `--tls-verify=false`/`--plain-http` only for the local HTTP registry.
