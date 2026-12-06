import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";

export function startTelemetry(endpoint: string, serviceName: string): NodeSDK {
  const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
  const sdk = new NodeSDK({
    serviceName,
    traceExporter: new OTLPTraceExporter({
      url: new URL("v1/traces", base).toString(),
    }),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({
          url: new URL("v1/metrics", base).toString(),
        }),
      }),
    ],
  });
  sdk.start();
  return sdk;
}
