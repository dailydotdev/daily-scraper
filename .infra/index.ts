import { Input, runtime } from '@pulumi/pulumi';
import * as k8s from '@pulumi/kubernetes';
import {
  config,
  createServiceAccountAndGrantRoles, deployApplicationSuite,
  detectIsAdhocEnv,
  getImageAndTag,
  nodeOptions,
} from '@dailydotdev/pulumi-common';

const isAdhocEnv = detectIsAdhocEnv();
const name = 'scraper';
const { image, imageTag } = getImageAndTag(`gcr.io/daily-ops/daily-${name}`);

const { serviceAccount } = createServiceAccountAndGrantRoles(
  `${name}-sa`,
  name,
  `daily-${name}`,
  [
    { name: 'profiler', role: 'roles/cloudprofiler.agent' },
    { name: 'trace', role: 'roles/cloudtrace.agent' },
    { name: 'secret', role: 'roles/secretmanager.secretAccessor' },
  ],
  isAdhocEnv
);

// A pod runs one shared Chrome: ~300Mi idle, ~900Mi at 2 concurrent requests
// and ~1.3Gi at 8 in load tests. The limit leaves room for heavy pages and for
// two browsers overlapping while one is recycled.
const memory = 1280
const maxMemory = 2560

const namespace = isAdhocEnv ? 'local' : 'daily';

// Each new pod can need a new spot node, so avoid adding and removing pods every
// few minutes. Scale up right away, but only scale down after 10 minutes of
// lower load, one pod a minute.
const hpaBehavior: k8s.types.input.autoscaling.v2.HorizontalPodAutoscalerBehavior =
  {
    scaleDown: {
      stabilizationWindowSeconds: 600,
      policies: [{ type: 'Pods', value: 1, periodSeconds: 60 }],
      selectPolicy: 'Min',
    },
  };

const envVars = config.requireObject<Record<string, string>>('env');

// With about 3 pods on spot nodes, one node shutting down can take most of them.
// Prefer other nodes and zones, but still start a pod when only one has room.
// deployApplicationSuite has no option for this, so add it to the deployment.
const spreadAcross = (
  topologyKey: string
): k8s.types.input.core.v1.TopologySpreadConstraint => ({
  maxSkew: 1,
  topologyKey,
  whenUnsatisfiable: 'ScheduleAnyway',
  labelSelector: { matchLabels: { app: name } },
  // Count only the version being rolled out, not the pods it replaces.
  matchLabelKeys: ['pod-template-hash'],
});

runtime.registerStackTransformation(({ type, props, opts }) => {
  if (type === 'kubernetes:apps/v1:Deployment') {
    props.spec.template.spec.topologySpreadConstraints = [
      spreadAcross('kubernetes.io/hostname'),
      spreadAcross('topology.kubernetes.io/zone'),
    ];
  }
  return { props, opts };
});

deployApplicationSuite({
  name,
  namespace,
  image,
  imageTag,
  serviceAccount,
  secrets: envVars,
  apps: [{
    env: [nodeOptions(maxMemory)],
    minReplicas: 3,
    maxReplicas: 20,
    limits: {
      memory: `${maxMemory}Mi`,
    },
    requests: {
      cpu: '400m',
      memory: `${memory}Mi`
    },
    readinessProbe: {
      httpGet: { path: '/ready', port: 'http' },
      initialDelaySeconds: 10,
    },
    // Liveness must NOT use /ready: it returns 503 when all browsers are busy,
    // so a healthy-but-saturated pod would be killed under load. /health always
    // reports ok and only fails if the process is actually wedged.
    livenessProbe: {
      httpGet: { path: '/health', port: 'http' },
      initialDelaySeconds: 10,
    },
    // One render takes most of a core for about a second, so a low CPU target
    // reads one or two renders as load and adds pods (it was 216m per pod, which
    // kept 10 pods on average for 0.8 cores of work). This is 500m per pod.
    // Memory follows the browser's age rather than traffic, so it is left out.
    metric: { type: 'memory_cpu', cpu: 125, memory: false },
    hpaBehavior,
    // Keep serving for 15s after a pod is told to stop, until the service no
    // longer routes to it. Then SIGTERM drains what is still in flight.
    disableLifecycle: false,
    ports: [{ containerPort: 3000, name: 'http' }],
    servicePorts: [{ targetPort: 3000, port: 80, name: 'http' }],
    createService: true,
    spot: { enabled: true, required: true }
  }],
  isAdhocEnv,
})
