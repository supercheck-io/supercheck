#!/usr/bin/env bash
# Supercheck K3s + gVisor Setup Script
#
# Installs K3s with containerd and gVisor (runsc) runtime for secure
# sandboxed test execution. Replaces Docker-socket-based execution.
#
# Usage:
#   curl -fsSL -o setup-k3s.sh https://raw.githubusercontent.com/supercheck-io/supercheck/v1.8.1/deploy/docker/setup-k3s.sh
#   sudo bash setup-k3s.sh
#   # or
#   chmod +x setup-k3s.sh && sudo ./setup-k3s.sh
#
# Upgrades: re-run this script. It is idempotent and refreshes the execution
# policy (NetworkPolicy, quota, RBAC). To refresh only those manifests without
# touching K3s or gVisor, run: sudo bash setup-k3s.sh --execution-plane-only
# Once the worker is running, check that it can start tests on this server:
#   sudo bash setup-k3s.sh --check-worker
# An installed K3s keeps its version. To upgrade it, see
# https://supercheck.io/docs/app/deployment/self-hosted#upgrade-k3s
#
# Prerequisites:
#   - Ubuntu 22.04+ or Debian 12+ (amd64/arm64)
#   - Root/sudo access
#   - Internet connectivity
#
# What this script does:
#   1. Installs K3s (single-node, containerd runtime)
#   2. Installs gVisor (runsc + containerd-shim-runsc-v1)
#   3. Configures containerd to use runsc handler
#   4. Creates gVisor RuntimeClass in Kubernetes
#   5. Creates supercheck-execution namespace, LimitRange, ResourceQuota, and NetworkPolicy
#   6. Creates restricted worker RBAC and a Docker-friendly kubeconfig
#   7. Labels the node for gVisor scheduling
#   8. Verifies gVisor works with a test pod

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

log()   { echo -e "${GREEN}[✓]${NC} $*"; }
warn()  { echo -e "${YELLOW}[!]${NC} $*"; }
error() { echo -e "${RED}[✗]${NC} $*" >&2; }
info()  { echo -e "${BLUE}[i]${NC} $*"; }

# Upgrade the mode saved by older runs, so restarts cannot expose admin credentials.
secure_kubeconfig() {
  local service_file="$1"
  local kubeconfig="$2"
  if [[ -f "$service_file" ]]; then
    local service_tmp
    service_tmp="$(mktemp)"
    awk '
      mode_arg { sub(/[0-7]+/, "600"); mode_arg = 0 }
      /--write-kubeconfig-mode/ {
        if (match($0, /--write-kubeconfig-mode[\047"]?[= ]+[\047"]?[0-7]+/)) {
          option = substr($0, RSTART, RLENGTH)
          sub(/[0-7]+$/, "600", option)
          $0 = substr($0, 1, RSTART - 1) option substr($0, RSTART + RLENGTH)
        } else mode_arg = 1
      }
      { print }
    ''' "$service_file" >"$service_tmp"
    if ! cmp -s "$service_file" "$service_tmp"; then
      install -m 644 "$service_tmp" "$service_file"
      systemctl daemon-reload
    fi
    rm -f "$service_tmp"
  fi
  if [[ -f "$kubeconfig" ]]; then chmod 600 "$kubeconfig"; fi
}

# The worker kubeconfig points at https://<host IP>:6443. When the host IP changed since K3s was
# installed (new VM IP, DHCP), add it to the API certificate; K3s re-issues it on restart.
# Anything that cannot be checked is skipped rather than treated as a mismatch.
ensure_api_tls_san() {
  command -v openssl &>/dev/null || return 0
  local sans
  sans="$(timeout 10 openssl s_client -connect 127.0.0.1:6443 </dev/null 2>/dev/null | openssl x509 -noout -ext subjectAltName 2>/dev/null || true)"
  if [[ -z "$sans" ]]; then
    warn "Could not read the K3s API certificate; skipping the host IP check"
    return 0
  fi
  grep -Eq "IP Address:${HOST_IP//./\\.}(,|\$)" <<<"$sans" && return 0
  warn "Host IP ${HOST_IP} is not in the K3s API certificate; adding it and restarting K3s"
  install -d -m 755 /etc/rancher/k3s/config.yaml.d
  # tls-san+ appends to any tls-san the operator set in config.yaml instead of replacing it.
  printf 'tls-san+:\n  - "%s"\n' "$HOST_IP" >/etc/rancher/k3s/config.yaml.d/50-supercheck-host-ip.yaml
  systemctl restart k3s
  for _ in $(seq 1 60); do
    k3s kubectl get nodes &>/dev/null && return 0
    sleep 2
  done
  error "K3s did not come back within 120 seconds after adding the host IP"
  exit 1
}

# An installed K3s is never upgraded here: Kubernetes must move one minor version at a time, and
# each step restarts the cluster. Point the operator at the documented steps instead.
warn_outdated_k3s() {
  local installed installed_minor pinned_minor
  installed="$(k3s --version 2>/dev/null | awk 'NR == 1 {print $3}' || true)"
  installed_minor="$(cut -d. -f2 <<<"$installed")"
  pinned_minor="$(cut -d. -f2 <<<"$K3S_VERSION")"
  if [[ ! "$installed_minor" =~ ^[0-9]+$ ]] || (( installed_minor >= pinned_minor )); then return 0; fi
  warn "K3s ${installed} is older than the version this release installs (${K3S_VERSION})"
  warn "Upgrade it when no tests are running: https://supercheck.io/docs/app/deployment/self-hosted#upgrade-k3s"
}

# Where every Compose file mounts the worker kubeconfig.
KUBECONFIG_MOUNT=/run/secrets/supercheck-kubeconfig

worker_containers() {
  docker ps -q --filter "volume=${KUBECONFIG_MOUNT}" 2>/dev/null || true
}

# The worker starts tests through the Kubernetes API on this server's own address. That connection
# passes the host firewall, unlike Docker-published ports, so ufw can block it while everything else
# looks healthy. Try it from inside each running worker. Prints the result, and returns 1 with the
# fix when no test could start. It never changes the firewall.
check_worker_access() {
  local ids id name source mounted server port firewall networks subnet
  local again="Then check again: sudo bash $0 --check-worker"
  ids="$(worker_containers)"
  if [[ -z "$ids" ]]; then
    echo "No running worker was found. Start Supercheck, then check again: sudo bash $0 --check-worker"
    return 1
  fi
  for id in $ids; do
    name="$(docker inspect -f '{{.Name}}' "$id")"
    name="${name#/}"
    if ! mounted="$(docker exec "$id" cat "$KUBECONFIG_MOUNT" 2>/dev/null)"; then
      echo "${name} is not running or cannot read its sandbox credentials. See: sudo docker logs ${name}"
      echo "$again"
      return 1
    fi
    # A running container keeps the file it started with after this script replaces it.
    source="$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"${KUBECONFIG_MOUNT}\"}}{{.Source}}{{end}}{{end}}" "$id")"
    if [[ "$mounted" != "$(cat "$source")" ]]; then
      echo "${name} still uses the sandbox credentials from before the last setup. Restart it with:"
      echo "  sudo docker restart ${name}"
      echo "$again"
      return 1
    fi
    server="$(sed -n 's/^ *server: *//p' "$source" | head -n1)"
    port="${server##*:}"
    # Any HTTP answer proves the path is open. This request carries no credentials.
    if docker exec "$id" curl -sk --noproxy '*' --connect-timeout 5 --max-time 10 \
      --retry 2 --retry-connrefused -o /dev/null "$server"; then
      echo "${name} can reach the test sandbox at ${server}"
      continue
    fi
    echo "${name} cannot reach the test sandbox at ${server}, so no test can start."
    if ! curl -sk --noproxy '*' --max-time 10 -o /dev/null "$server"; then
      echo "K3s does not answer on this server either. Check it with: sudo systemctl status k3s"
      echo "If the address of this server changed, run this script again without options."
      return 1
    fi
    networks="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{println .NetworkID}}{{end}}' "$id")"
    firewall="$(LC_ALL=C ufw status 2>/dev/null || true)"
    if [[ "$firewall" == "Status: active"* ]]; then
      echo "The ufw firewall is on. Allow the worker's network with:"
    else
      echo "Allow TCP port ${port} in the firewall of this server, from the worker's network:"
    fi
    # shellcheck disable=SC2086 # one argument per network
    docker network inspect -f '{{range .IPAM.Config}}{{println .Subnet}}{{end}}' $networks |
      while read -r subnet; do
        [[ "$subnet" == *.* ]] || continue # the address in the kubeconfig is IPv4
        if [[ "$firewall" == "Status: active"* ]]; then
          echo "  sudo ufw allow from ${subnet} to any port ${port} proto tcp"
        else
          echo "  ${subnet}"
        fi
      done
    echo "$again"
    return 1
  done
}

# ─── Execution-plane manifests (idempotent; also run alone by --execution-plane-only) ───

apply_runtimeclass() {
  log "Creating gVisor RuntimeClass..."
  k3s kubectl apply -f - <<'YAML'
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: gvisor
handler: runsc
overhead:
  podFixed:
    memory: "64Mi"
    cpu: "50m"
scheduling:
  nodeSelector:
    gvisor.io/enabled: "true"
  tolerations:
    - key: workload
      operator: Equal
      value: worker
      effect: NoSchedule
YAML
}

apply_execution_namespace() {
  log "Creating supercheck-execution namespace, LimitRange, ResourceQuota, and NetworkPolicy..."
  k3s kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Namespace
metadata:
  name: supercheck-execution
  labels:
    app.kubernetes.io/name: supercheck-execution
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
---
# Zero-permission ServiceAccount mounted by execution Jobs. The worker creates
# the per-run payload Secrets; this SA only runs the Job pod itself.
apiVersion: v1
kind: ServiceAccount
metadata:
  name: execution-runner
  namespace: supercheck-execution
  labels:
    app.kubernetes.io/part-of: supercheck
automountServiceAccountToken: false
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: execution-limits
  namespace: supercheck-execution
  labels:
    app.kubernetes.io/part-of: supercheck
spec:
  hard:
    requests.cpu: "4"
    requests.memory: "12Gi"
    limits.cpu: "8"
    limits.memory: "16Gi"
    count/jobs.batch: "10"
    pods: "10"
---
apiVersion: v1
kind: LimitRange
metadata:
  name: execution-guardrails
  namespace: supercheck-execution
  labels:
    app.kubernetes.io/part-of: supercheck
spec:
  limits:
    - type: Container
      min:
        cpu: "100m"
        memory: "128Mi"
      defaultRequest:
        cpu: "250m"
        memory: "768Mi"
      default:
        cpu: "1500m"
        memory: "2Gi"
      max:
        cpu: "4"
        memory: "9Gi"
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: execution-egress
  namespace: supercheck-execution
  labels:
    app.kubernetes.io/part-of: supercheck
spec:
  podSelector: {}
  policyTypes:
    - Ingress
    - Egress
  ingress: []
  egress:
    # DNS only through the cluster resolver, so pods cannot query private resolvers.
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
              - 169.254.169.254/32
              - 100.100.100.200/32
              # Azure WireServer and Oracle Cloud metadata, as in the app and worker SSRF guards.
              - 168.63.129.16/32
              - 192.0.0.192/32
              - 100.64.0.0/10
              - 169.254.0.0/16
              - 10.0.0.0/8
              - 172.16.0.0/12
              - 192.168.0.0/16
      # Any public port except mail (25, 465, 587, 2525) and this host's control plane
      # (6443 API, 2379-2380 etcd, 9100 node metrics, 9253 node-local-dns metrics, 9345 supervisor,
      # 10250 kubelet, 10255 kubelet read-only, 10256 kube-proxy health), which public node IPs expose.
      ports:
        - protocol: TCP
          port: 1
          endPort: 24
        - protocol: TCP
          port: 26
          endPort: 464
        - protocol: TCP
          port: 466
          endPort: 586
        - protocol: TCP
          port: 588
          endPort: 2378
        - protocol: TCP
          port: 2381
          endPort: 2524
        - protocol: TCP
          port: 2526
          endPort: 6442
        - protocol: TCP
          port: 6444
          endPort: 9099
        - protocol: TCP
          port: 9101
          endPort: 9252
        - protocol: TCP
          port: 9254
          endPort: 9344
        - protocol: TCP
          port: 9346
          endPort: 10249
        - protocol: TCP
          port: 10251
          endPort: 10254
        - protocol: TCP
          port: 10257
          endPort: 65535
        # Redundant with the ranges above, for a CNI that ignores endPort.
        - protocol: TCP
          port: 80
        - protocol: TCP
          port: 443
        - protocol: TCP
          port: 8080
        - protocol: TCP
          port: 8443
YAML
}

apply_worker_rbac() {
  log "Creating restricted worker RBAC for external Docker Compose workers..."
  k3s kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Namespace
metadata:
  name: supercheck-workers
  labels:
    app.kubernetes.io/name: supercheck-workers
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: supercheck-worker
  namespace: supercheck-workers
  labels:
    app.kubernetes.io/name: supercheck-worker
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: execution-manager
  namespace: supercheck-execution
  labels:
    app.kubernetes.io/part-of: supercheck
rules:
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["create", "get", "list", "watch", "delete", "deletecollection"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list", "watch", "delete"]
  # Lets the worker see why the cluster rejected a Job's pod (admission denial) and fail fast.
  - apiGroups: [""]
    resources: ["events"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["get", "create"]
  # Ephemeral, Job-owned payload/runtime Secrets. The execution pod only mounts
  # these objects; the zero-permission execution-runner SA cannot read them.
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["create"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: worker-execution-manager
  namespace: supercheck-execution
  labels:
    app.kubernetes.io/part-of: supercheck
subjects:
  - kind: ServiceAccount
    name: supercheck-worker
    namespace: supercheck-workers
roleRef:
  kind: Role
  name: execution-manager
  apiGroup: rbac.authorization.k8s.io
---
apiVersion: v1
kind: Secret
metadata:
  name: supercheck-worker-token
  namespace: supercheck-workers
  annotations:
    kubernetes.io/service-account.name: supercheck-worker
type: kubernetes.io/service-account-token
YAML
}

apply_execution_plane() {
  apply_runtimeclass
  apply_execution_namespace
  apply_worker_rbac
}

EXECUTION_PLANE_ONLY=false
CHECK_WORKER=false
for arg in "$@"; do
  case "$arg" in
    --execution-plane-only) EXECUTION_PLANE_ONLY=true ;;
    --check-worker) CHECK_WORKER=true ;;
    *)
      error "Unknown argument: $arg (supported: --execution-plane-only, --check-worker)"
      exit 64
      ;;
  esac
done

# Drops pod traffic to the cloud instance-metadata address in the raw table, before
# conntrack and before K3s starts, so a cloud-hosted node never exposes it to pods in the
# pod-start window. Only PREROUTING (traffic arriving from pods) is matched: the host's own
# OUTPUT traffic to metadata keeps working. The rule is re-applied at every boot, ahead of k3s.
install_metadata_block() {
  if ! command -v iptables &>/dev/null; then
    warn "iptables not found; skipping the host metadata block (the NetworkPolicy still blocks 169.254.169.254)"
    return 0
  fi
  local unit=/etc/systemd/system/supercheck-metadata-block.service unit_tmp
  unit_tmp="$(mktemp)"
  cat >"$unit_tmp" <<'UNIT'
[Unit]
Description=Block pod access to the cloud instance metadata address
Before=k3s.service
After=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -w -t raw -C PREROUTING -d 169.254.169.254/32 -j DROP 2>/dev/null || iptables -w -t raw -I PREROUTING -d 169.254.169.254/32 -j DROP'

[Install]
WantedBy=multi-user.target
UNIT
  install -d -m 755 "$(dirname "$unit")"
  if ! cmp -s "$unit" "$unit_tmp"; then
    install -m 644 "$unit_tmp" "$unit"
    systemctl daemon-reload
  fi
  rm -f "$unit_tmp"
  # Restart (not just start): an already-active oneshot would not re-run ExecStart, so a
  # rule lost to a firewall reload would stay missing.
  systemctl enable supercheck-metadata-block.service
  systemctl restart supercheck-metadata-block.service
  log "Host rule dropping pod traffic to 169.254.169.254 installed"
}

# ─── Preflight checks ────────────────────────────────────────────────────────

if [[ $EUID -ne 0 ]]; then
  error "This script must be run as root (use sudo)"
  exit 1
fi

if [[ "$CHECK_WORKER" == true ]]; then
  check_worker_access || exit 1
  exit 0
fi

OS=$(uname -s)
if [[ "$OS" != "Linux" ]]; then
  error "This script requires Linux. K3s and gVisor do not support $OS."
  error "Supercheck's sandboxed execution requires a Linux server (Ubuntu 22.04+, Debian 12+)."
  exit 1
fi

ARCH=$(uname -m)
if [[ "$ARCH" != "x86_64" ]] && [[ "$ARCH" != "aarch64" ]]; then
  error "Unsupported architecture: $ARCH (only x86_64 and aarch64 are supported)"
  exit 1
fi

# Map arch for gVisor downloads
if [[ "$ARCH" == "x86_64" ]]; then
  GVISOR_ARCH="x86_64"
elif [[ "$ARCH" == "aarch64" ]]; then
  GVISOR_ARCH="aarch64"
fi

if command -v k3s &>/dev/null; then
  secure_kubeconfig /etc/systemd/system/k3s.service /etc/rancher/k3s/k3s.yaml
fi

if [[ "$EXECUTION_PLANE_ONLY" == true ]]; then
  if ! command -v k3s &>/dev/null; then
    error "K3s is not installed; run this script without --execution-plane-only first"
    exit 1
  fi
  export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
  if ! k3s kubectl get nodes &>/dev/null; then
    error "The K3s API is not reachable; check: systemctl status k3s"
    exit 1
  fi
  info "Refreshing execution-plane manifests only (K3s and gVisor are left untouched)"
  install_metadata_block
  apply_execution_plane
  log "Execution plane refreshed (namespaces, RuntimeClass, RBAC, NetworkPolicy, LimitRange, ResourceQuota, Pod Security labels)"
  exit 0
fi

if ! command -v sha512sum &>/dev/null; then
  error "sha512sum is required to verify gVisor downloads"
  exit 1
fi

# The gVisor release archive is .tar.bz2 and "tar -xjf" shells out to bzip2.
# Minimal Ubuntu/Debian images (including every current Ubuntu cloud image) ship
# tar, gzip and xz but not bzip2, so this fails with a misleading
# "tar (child): bzip2: Cannot exec: No such file or directory" after the
# download and checksum have already succeeded.
if ! command -v bzip2 &>/dev/null; then
  error "bzip2 is required to extract the gVisor release archive"
  error "Install it first, then re-run this script:"
  error "  apt-get install -y bzip2"
  exit 1
fi

HOST_IP=$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") {print $(i+1); exit}}')
if [[ -z "$HOST_IP" ]]; then
  error "Failed to detect host IP address for Kubernetes API access"
  exit 1
fi

info "Architecture: $ARCH"
info "Host IP: $HOST_IP"
info "Starting Supercheck K3s + gVisor setup..."

# ─── Configuration ────────────────────────────────────────────────────────────

# Pin K3s to a vetted version and use the official gVisor release channel format.
# When it moves to a new minor, extend the version list under "Upgrade K3s" in the self-hosted docs.
K3S_VERSION="v1.37.4+k3s1"
# gVisor is pinned for the same reason as K3s: the release archive's contents are
# part of the contract (runsc plus the gvisor-bin/ sidecar tree), and an upstream
# packaging change has already broken installs twice. Override with GVISOR_RELEASE.
GVISOR_RELEASE="${GVISOR_RELEASE:-20261005.0}"
TMP_DIR="$(mktemp -d)"
WORKER_KUBECONFIG_TMP=""
trap 'rm -rf "$TMP_DIR"; if [[ -n "${WORKER_KUBECONFIG_TMP:-}" ]]; then rm -f "$WORKER_KUBECONFIG_TMP"; fi' EXIT

# ─── Step 0: Host rule blocking pod access to instance metadata ──────────────

install_metadata_block

# ─── Step 1: Install K3s (containerd, no Docker) ─────────────────────────────

if command -v k3s &>/dev/null; then
  warn "K3s is already installed, skipping installation"
  warn_outdated_k3s
  ensure_api_tls_san
else
  log "Installing K3s ${K3S_VERSION} with containerd runtime..."
  curl -fsSL https://get.k3s.io -o "${TMP_DIR}/install-k3s.sh"
  chmod 0755 "${TMP_DIR}/install-k3s.sh"
  INSTALL_K3S_VERSION="${K3S_VERSION}" sh "${TMP_DIR}/install-k3s.sh" \
    --write-kubeconfig-mode 600 \
    --tls-san "${HOST_IP}" \
    --disable traefik

  # Wait for K3s to be ready
  info "Waiting for K3s to be ready..."
  for _ in $(seq 1 60); do
    if k3s kubectl get nodes &>/dev/null; then
      break
    fi
    sleep 2
  done

  if ! k3s kubectl get nodes &>/dev/null; then
    error "K3s failed to start within 120 seconds"
    exit 1
  fi
  log "K3s installed and running"
fi

# Set up kubectl alias
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml

# ─── Step 2: Install gVisor (runsc) ──────────────────────────────────────────

# A runsc installed by an earlier version of this script, or by an interrupted
# run, has no gvisor-bin/gvisor_sentry sidecar, so it is reinstalled
# (idempotent) rather than skipped. Check the file, not the directory: the
# directory is created before its contents are copied.
if command -v runsc &>/dev/null && [[ -x /usr/local/bin/gvisor-bin/gvisor_sentry ]]; then
  warn "gVisor (runsc) is already installed: $(runsc --version 2>&1 | head -1)"
else
  log "Installing gVisor (runsc) release ${GVISOR_RELEASE}..."

  # gVisor retired the standalone runsc / containerd-shim-runsc-v1 assets
  # from storage.googleapis.com (curl 404s since the distribution format
  # change — verified live 2026-09-16). The shim now ships inside
  # gvisor-<arch>.tar.bz2 on the GitHub release, checksummed by SHA512SUMS.
  # GVISOR_RELEASE normalization: strip an optional "release-" prefix so both
  # the legacy "20240101.0" and the GitHub tag form "release-20240101.0" work.
  GVISOR_TAG="${GVISOR_RELEASE#release-}"
  if [ "${GVISOR_TAG}" = "latest" ]; then
    GVISOR_BASE="https://github.com/google/gvisor/releases/latest/download"
  else
    GVISOR_BASE="https://github.com/google/gvisor/releases/download/release-${GVISOR_TAG}"
  fi

  curl -fsSL "${GVISOR_BASE}/gvisor-${GVISOR_ARCH}.tar.bz2" -o "${TMP_DIR}/gvisor-${GVISOR_ARCH}.tar.bz2"
  curl -fsSL "${GVISOR_BASE}/SHA512SUMS" -o "${TMP_DIR}/SHA512SUMS"

  (
    cd "$TMP_DIR"
    grep "gvisor-${GVISOR_ARCH}.tar.bz2" SHA512SUMS | sha512sum -c -
    tar -xjf "gvisor-${GVISOR_ARCH}.tar.bz2"
  )

  install -m 0755 "${TMP_DIR}/runsc" /usr/local/bin/runsc
  install -m 0755 "${TMP_DIR}/containerd-shim-runsc-v1" /usr/local/bin/containerd-shim-runsc-v1

  # Current releases ship the sandbox "sentry" sidecar in a gvisor-bin/
  # directory inside the same archive. runsc resolves it relative to its own
  # binary and defaults to --sidecar-usage-policy=strict, so the whole directory
  # has to be installed next to runsc; copying only the two binaries above
  # leaves every sandbox pod stuck on
  #   sidecar "gvisor_sentry" not usable
  #   (stat /usr/local/bin/gvisor-bin/gvisor_sentry: no such file or directory).
  # Guarded so older archives without gvisor-bin/ keep working.
  if [[ -d "${TMP_DIR}/gvisor-bin" ]]; then
    install -d -m 0755 /usr/local/bin/gvisor-bin
    # Regular files only, so a subdirectory in a future archive cannot abort the copy.
    for sidecar in "${TMP_DIR}"/gvisor-bin/*; do
      [[ -f "$sidecar" ]] || continue
      install -m 0755 "$sidecar" /usr/local/bin/gvisor-bin/
    done
    if [[ ! -x /usr/local/bin/gvisor-bin/gvisor_sentry ]]; then
      error "gVisor archive did not contain gvisor-bin/gvisor_sentry"
      exit 1
    fi
  fi

  log "gVisor installed: $(runsc --version 2>&1 | head -1)"
fi

# ─── Step 3: Configure containerd for gVisor ─────────────────────────────────

CONTAINERD_CONFIG_DIR="/var/lib/rancher/k3s/agent/etc/containerd"
CONTAINERD_TEMPLATE="${CONTAINERD_CONFIG_DIR}/config-v3.toml.tmpl"

mkdir -p "$CONTAINERD_CONFIG_DIR"

if [[ -f "$CONTAINERD_TEMPLATE" ]] && grep -q "runsc" "$CONTAINERD_TEMPLATE"; then
  warn "containerd already configured for gVisor, skipping"
else
  log "Configuring containerd to use gVisor runtime..."

  # K3s 1.32+ runs containerd 2.x.  The supported customization path is a
  # config-v3 template that extends K3s' built-in base template instead of
  # copying the full rendered config into this script.  That keeps us aligned
  # with upstream defaults (registry, snapshotter, CNI, pause image, etc.)
  # while still adding the runsc runtime handler we need for gVisor.
  #
  # The shim binary is installed to /usr/local/bin.  To ensure containerd
  # discovers it regardless of its own PATH, we also symlink it into /usr/bin.
  if [[ -f /usr/local/bin/containerd-shim-runsc-v1 ]] && [[ ! -e /usr/bin/containerd-shim-runsc-v1 ]]; then
    ln -s /usr/local/bin/containerd-shim-runsc-v1 /usr/bin/containerd-shim-runsc-v1
  fi

  cat > "$CONTAINERD_TEMPLATE" << 'TOML'
{{ template "base" . }}

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
TOML

  log "containerd config written to $CONTAINERD_TEMPLATE"
fi

# ─── Step 4: Restart K3s to pick up containerd changes ───────────────────────

log "Restarting K3s to apply containerd configuration..."
secure_kubeconfig /etc/systemd/system/k3s.service /etc/rancher/k3s/k3s.yaml
systemctl restart k3s

# Wait for K3s to be ready after restart
info "Waiting for K3s to be ready after restart..."
for _ in $(seq 1 60); do
  if k3s kubectl get nodes 2>/dev/null | grep -q " Ready"; then
    break
  fi
  sleep 2
done

if ! k3s kubectl get nodes 2>/dev/null | grep -q " Ready"; then
  error "K3s failed to become ready after restart"
  exit 1
fi
chmod 600 /etc/rancher/k3s/k3s.yaml
log "K3s restarted successfully"

# ─── Step 5: Create gVisor RuntimeClass ───────────────────────────────────────

apply_runtimeclass

# ─── Step 6: Create execution namespace + guardrails ─────────────────────────

apply_execution_namespace

# ─── Step 7: Create restricted worker RBAC + kubeconfig ──────────────────────

apply_worker_rbac

WORKER_KUBECONFIG="/etc/rancher/k3s/supercheck-worker.kubeconfig"
API_SERVER=$(k3s kubectl config view --raw -o jsonpath='{.clusters[0].cluster.server}')
API_PORT="${API_SERVER##*:}"
API_SERVER="https://${HOST_IP}:${API_PORT}"
CA_DATA=$(k3s kubectl config view --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
TOKEN=""

info "Waiting for worker service-account token..."
for _ in $(seq 1 30); do
  TOKEN=$(k3s kubectl get secret supercheck-worker-token -n supercheck-workers -o jsonpath='{.data.token}' 2>/dev/null | base64 -d || true)
  if [[ -n "$TOKEN" ]]; then
    break
  fi
  sleep 1
done

if [[ -z "$TOKEN" ]]; then
  error "Failed to retrieve service-account token for supercheck-worker"
  exit 1
fi

WORKER_KUBECONFIG_TMP="$(mktemp "${WORKER_KUBECONFIG}.XXXXXX")"
cat > "$WORKER_KUBECONFIG_TMP" <<EOF
apiVersion: v1
kind: Config
clusters:
  - name: supercheck-k3s
    cluster:
      certificate-authority-data: ${CA_DATA}
      server: ${API_SERVER}
contexts:
  - name: supercheck-worker@supercheck-k3s
    context:
      cluster: supercheck-k3s
      user: supercheck-worker
      namespace: supercheck-execution
current-context: supercheck-worker@supercheck-k3s
users:
  - name: supercheck-worker
    user:
      token: ${TOKEN}
EOF

# The worker container runs as pwuser (UID/GID 1001 per the Playwright image;
# compose runs it as "pwuser:pwuser" with NO supplemental groups, and docker
# --user does not apply the host's group database). The kubeconfig is
# bind-mounted read-only, so the file must be group-readable by gid 1001.
chgrp 1001 "$WORKER_KUBECONFIG_TMP"
chmod 0440 "$WORKER_KUBECONFIG_TMP"
mv -f "$WORKER_KUBECONFIG_TMP" "$WORKER_KUBECONFIG"
log "Restricted worker kubeconfig written to $WORKER_KUBECONFIG (group-readable by GID 1001 / pwuser)"

# ─── Step 8: Label the node for gVisor scheduling ────────────────────────────

NODE_NAME=$(k3s kubectl get nodes -o jsonpath='{.items[0].metadata.name}')
log "Labeling node '$NODE_NAME' for gVisor scheduling..."
k3s kubectl label node "$NODE_NAME" gvisor.io/enabled=true --overwrite

# ─── Step 9: Verify gVisor works ─────────────────────────────────────────────

log "Verifying gVisor sandbox with a test pod..."
k3s kubectl delete pod gvisor-test -n supercheck-execution --ignore-not-found 2>/dev/null

k3s kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata:
  name: gvisor-test
  namespace: supercheck-execution
spec:
  runtimeClassName: gvisor
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 65534
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: test
      image: busybox:1.37.0
      command: ["sh", "-c", "echo 'gVisor sandbox works!' && dmesg 2>&1 | head -1 || echo 'dmesg blocked (expected in gVisor)'"]
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
YAML

# Wait for test pod to complete
info "Waiting for test pod to complete..."
for _ in $(seq 1 60); do
  STATUS=$(k3s kubectl get pod gvisor-test -n supercheck-execution -o jsonpath='{.status.phase}' 2>/dev/null || echo "Pending")
  if [[ "$STATUS" == "Succeeded" ]] || [[ "$STATUS" == "Failed" ]]; then
    break
  fi
  sleep 2
done

if [[ "$STATUS" == "Succeeded" ]]; then
  log "gVisor verification passed!"
  k3s kubectl logs gvisor-test -n supercheck-execution 2>/dev/null || true
else
  warn "gVisor test pod status: $STATUS"
  k3s kubectl describe pod gvisor-test -n supercheck-execution 2>/dev/null | tail -20
  error "gVisor verification failed - check the pod events above"
  exit 1
fi

# Clean up test pod
k3s kubectl delete pod gvisor-test -n supercheck-execution --ignore-not-found 2>/dev/null

# ─── Summary ──────────────────────────────────────────────────────────────────

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
log "Supercheck K3s + gVisor setup complete!"
echo ""
info "K3s:       $(k3s --version 2>&1 | head -1)"
info "gVisor:    $(runsc --version 2>&1 | head -1)"
info "Node:      $NODE_NAME (gvisor.io/enabled=true)"
info "Execution NS: supercheck-execution (restricted PSS, limit range, quota, egress policy)"
echo ""
info "Next steps:"
info "  1. Follow the deployment guide: https://supercheck.io/docs/app/deployment/self-hosted"
info "  2. Or start the stack from deploy/docker (for HTTPS, set COMPOSE_PROFILES=https,"
info "     APP_DOMAIN and ACME_EMAIL in .env first): sudo docker compose up -d"
info "  3. Once the worker is running, check that it can start tests:"
info "     sudo bash $0 --check-worker"
info ""
info "Admin access:       sudo k3s kubectl get nodes (admin kubeconfig is root-only)"
info "Worker kubeconfig:  ${WORKER_KUBECONFIG}"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# On a re-run the worker is already up. The setup itself succeeded, so only warn.
if [[ -n "$(worker_containers)" ]] && ! WORKER_ACCESS="$(check_worker_access)"; then
  warn "The running worker cannot start tests:"
  echo "$WORKER_ACCESS"
fi
