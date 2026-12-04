#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { stageDailyBargainImages } from "./daily-bargain-images.mjs";
import { writeSnapshotFiles } from "./write-snapshot-files.mjs";
import { runRefreshCommand } from "./refresh-command.mjs";
import { collectReportedImageIds } from "./catalog-image-fallbacks.mjs";
import { uploadFileAtomic } from "./ftp-atomic-upload.mjs";
import { writeCompressedVariants } from "./precompress-assets.mjs";
import { acquireRefreshLock } from "./refresh-lock.mjs";
import { publishCatalogueArchive } from "./publish-catalogue-archive.mjs";
import { publishRefreshTargets } from "./refresh-publication.mjs";
import {
  inspectPriceChangesCsv,
  inspectPriceChangesJson,
  PRICE_CHANGES_PREVIEW_LIMIT,
} from "./price-change-export.mjs";
import { writeProductDetailsJsonl } from "./catalog-details.mjs";
import { writeCatalogHealthSnapshot } from "./catalog-health.mjs";
import { resolveRefreshOutputPaths } from "./refresh-output-paths.mjs";
import { isPublishedPartialReceipt, mergeFoodPages } from "./partial-catalog.mjs";
import { retailerRecheck, recheckTimesAdvance } from "./retailer-recheck.mjs";
import { canUseFirefoxFallback, reconcileFullCatalogue } from "./reconcile-full-catalog.mjs";
import { buildArchiveFallback } from "./archive-fallback.mjs";
import { prepareRetailerOutage } from "./retailer-outage.mjs";
import { writeRuntimeCatalog } from "./catalog-runtime.mjs";
import { writeCatalogBootstrap } from "./catalog-bootstrap.mjs";
import {
  appendRunnerDiagnostic, describeRefreshError, refreshErrorCode, runnerFailureRecord, tryRefreshHosts,
} from "./refresh-runner-failures.mjs";
import {
  evaluateCatalogContraction,
  evaluateCatalogCoverage,
  evaluateCoverageBaselineConfirmation,
  parseRetailerBaselineApprovals,
} from "./catalog-publication-guard.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
loadLocalEnv(resolve(projectRoot, ".env.local"));
const uploadEnabled = !process.argv.includes("--no-upload");
const archiveOnly = process.argv.includes("--archive-only");
const publishStaged = process.argv.includes("--publish-staged");
const mirrorOnly = process.argv.includes("--mirror-only");
const archiveSpool = resolve(projectRoot, ".cache/catalogue-archive");
const foodPageOnly = process.argv.includes("--food-page");
const fullCatalogueOnly = process.env.POSOKANEI_FULL_CATALOGUE_ONLY === "1";
if (fullCatalogueOnly && foodPageOnly) {
  throw new Error("The publisher requires a full catalogue. Food-page refresh is disabled.");
}
const compressionOnly = process.argv.includes("--compression-only");
const imagesOnly = process.argv.includes("--images-only");
const fullRefresh = !compressionOnly && !imagesOnly && !archiveOnly && !publishStaged;
if ([compressionOnly, imagesOnly, archiveOnly, publishStaged, foodPageOnly].filter(Boolean).length > 1 ||
    (mirrorOnly && !publishStaged)) {
  throw new Error("Choose one refresh mode; --mirror-only requires --publish-staged.");
}
const {
  snapshotPath,
  metaPath,
  runtimePath,
  bootstrapPath,
  priceChangesPath,
  priceChangesJsonPath,
  priceChangesPreviewPath,
  priceChangesGzipPath,
  productDetailsPath,
  catalogHealthPath,
  refreshStatusPath,
  dailyBargainPath,
} = resolveRefreshOutputPaths({
  projectRoot,
  env: process.env,
  compressionOnly,
});
const ftpTargets = buildFtpTargets();
const primaryTarget = ftpTargets[0];
const retailerDatabase = process.env.POSOKANEI_RETAILER_DATABASE;
const remoteRefreshHost = process.env.POSOKANEI_REFRESH_HOST || "";
const remoteRefreshHosts = parseRefreshHosts(
  process.env.POSOKANEI_REFRESH_HOSTS || remoteRefreshHost,
);
const downloadOnlyHosts = new Set(parseRefreshHosts(process.env.POSOKANEI_DOWNLOAD_ONLY_HOSTS || ""));
const guardedSourceCodes = new Set(["catalog_coverage_degraded", "catalog_contraction_blocked"]);
const transientSourceCodes = new Set([
  "upstream_timeout", "upstream_http_500", "upstream_http_502", "upstream_http_503", "upstream_http_504",
]);
const minimumProducts = Number(process.env.POSOKANEI_MIN_PRODUCTS || 1000);
const maximumCatalogDropRatio = Number(
  process.env.POSOKANEI_MAX_CATALOG_DROP_RATIO || 0.03,
);
const requiredContractionConfirmations = Number(
  process.env.POSOKANEI_CATALOG_DROP_CONFIRMATIONS || 2,
);
const contractionToleranceRatio = Number(
  process.env.POSOKANEI_CATALOG_DROP_TOLERANCE_RATIO || 0.01,
);
const maximumRootCategoryDropRatio = Number(
  process.env.POSOKANEI_MAX_ROOT_CATEGORY_DROP_RATIO || 0.05,
);
const maximumRetailerDropRatio = Number(
  process.env.POSOKANEI_MAX_RETAILER_DROP_RATIO || 0.2,
);
const maximumOfferDropRatio = Number(
  process.env.POSOKANEI_MAX_OFFER_DROP_RATIO || 0.08,
);
const requiredCoverageConfirmations = Number(
  process.env.POSOKANEI_COVERAGE_CONFIRMATIONS || 6,
);
const coverageConfirmationMinimumAgeMs = Number(
  process.env.POSOKANEI_COVERAGE_MIN_AGE_SECONDS || 21600,
) * 1000;
const coverageConfirmationToleranceRatio = Number(
  process.env.POSOKANEI_COVERAGE_TOLERANCE_RATIO || 0.01,
);
const approvedRetailerBaselines = parseRetailerBaselineApprovals(
  process.env.POSOKANEI_APPROVE_RETAILER_BASELINE,
);
const publicCatalogUrl =
  process.env.POSOKANEI_PUBLIC_CATALOG_URL ||
  publicDataUrl(primaryTarget, "catalog.json");
const publicMetaUrl =
  process.env.POSOKANEI_PUBLIC_META_URL || publicCatalogUrl.replace(/catalog\.json$/, "catalog-meta.json");
const refreshLockPath = resolve(
  projectRoot,
  process.env.POSOKANEI_REFRESH_LOCK || ".cache/catalog-refresh.lock",
);
const previousSnapshotCachePath = resolve(
  projectRoot,
  process.env.POSOKANEI_PREVIOUS_SNAPSHOT_CACHE || ".cache/catalog-previous.json",
);
const contractionStatePath = resolve(
  projectRoot,
  process.env.POSOKANEI_CATALOG_CONTRACTION_STATE
    || ".cache/catalog-contraction-state.json",
);
const coverageStatePath = resolve(
  projectRoot,
  process.env.POSOKANEI_CATALOG_COVERAGE_STATE
    || ".cache/catalog-coverage-state.json",
);
const configuredPreviousSnapshotPath = process.env.POSOKANEI_PREVIOUS_SNAPSHOT
  ? resolve(projectRoot, process.env.POSOKANEI_PREVIOUS_SNAPSHOT)
  : "";
const imageFallbackOutputDir = resolve(
  projectRoot,
  process.env.POSOKANEI_IMAGE_FALLBACK_OUT
    || ".cache/catalog-refresh-output/image-fallbacks",
);
const imageFallbackSummaryPath = resolve(
  projectRoot,
  process.env.POSOKANEI_IMAGE_FALLBACK_SUMMARY
    || ".cache/catalog-refresh-output/image-fallback-summary.json",
);
const imageFallbackStatePath = resolve(
  projectRoot,
  process.env.POSOKANEI_IMAGE_FALLBACK_STATE
    || ".cache/catalog-image-fallback-state.json",
);
const maximumPublishedImageFallbackBytes = 6 * 1024 * 1024;
const runnerDiagnosticsPath = resolve(projectRoot, ".cache/refresh-runner-diagnostics.jsonl");
let detailVerificationProductId = "";
let compressedPublicationFiles = [];
let imageFallbackPublicationFiles = [];
let reportedImageIds = [];
let catalogueSourceHost = "local";
let prepareDownloadHostImages = false;
let publicationReceiptReady = false;
let imagePreparation;

const releaseRefreshLock = await acquireRefreshLock(refreshLockPath);
if (!releaseRefreshLock) {
  console.log("Another catalogue refresh is already running; this overlapping run was skipped.");
} else {
  try {
    if (archiveOnly) {
      if (uploadEnabled) await publishPendingArchive();
    } else if (publishStaged) {
      await publishStagedCatalogue();
    } else if (compressionOnly) await deployCurrentCatalogueCompression();
    else if (imagesOnly) await publishCurrentImageFallbacks();
    else await refreshCatalog();
  } catch (error) {
    if (fullRefresh) await recordRefreshFailure(error);
    throw error;
  } finally {
    if (fullRefresh && uploadEnabled) {
      await publishPendingArchive().catch(error => {
        console.error(`Daily catalogue archive upload pending: ${error.message}`);
      });
    }
    await releaseRefreshLock();
  }
}

async function publishPendingArchive() {
  let password;
  await publishCatalogueArchive({
    spool: archiveSpool,
    catalogueUrl: publicCatalogUrl,
    upload: async (file, remote) => {
      password ??= await readTargetPassword(primaryTarget);
      await publishDataFile(file, remote, primaryTarget, password);
    },
  });
}

async function publishStagedCatalogue() {
  if (!uploadEnabled) throw new Error("--publish-staged requires uploads to be enabled.");
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
  if (fullCatalogueOnly && snapshot.partial_refresh) {
    throw new Error("The publisher requires a full catalogue. The staged catalogue is partial.");
  }
  const generatedAt = snapshot.generated_at;
  if (snapshot.source !== "https://api.posokanei.gov.gr" ||
      !Array.isArray(snapshot.products) || snapshot.products.length < minimumProducts ||
      !Number.isFinite(Date.parse(generatedAt))) {
    throw new Error("Staged catalogue is incomplete or has an unverified source.");
  }
  for (const file of [metaPath, runtimePath, bootstrapPath, catalogHealthPath,
    priceChangesJsonPath, priceChangesPreviewPath, refreshStatusPath]) {
    const data = JSON.parse(await readFile(file, "utf8"));
    const receipt = file === refreshStatusPath;
    const partialReceipt = receipt && snapshot.partial_refresh;
    const fileGeneration = partialReceipt ? data.published_at : data.generated_at;
    if (fileGeneration !== generatedAt || (receipt && (partialReceipt
        ? !isPublishedPartialReceipt(data, snapshot)
        : data.status !== "ok"))) {
      throw new Error(`Staged file does not match the successful catalogue: ${file}`);
    }
  }
  const detail = (await readFile(productDetailsPath, "utf8")).split("\n", 1)[0];
  detailVerificationProductId = JSON.parse(detail).id;
  if (!detailVerificationProductId) throw new Error("Staged product details are incomplete.");
  compressedPublicationFiles = await writeCatalogueCompressionVariants();
  const targets = mirrorOnly ? ftpTargets.filter(target => target.name === "legacy") : ftpTargets;
  if (!targets.length) throw new Error("No requested publication target is configured.");
  for (const target of targets) await publishRefreshToTarget(target, generatedAt);
  await publishPendingArchive();
  console.log(`Published staged catalogue ${generatedAt} to ${targets.map(target => target.name).join(", ")}.`);
}

async function publishCurrentImageFallbacks() {
  const summary = JSON.parse(await readFile(imageFallbackSummaryPath, "utf8"));
  imageFallbackPublicationFiles = normalizeImageFallbackFiles(
    summary.files,
    imageFallbackOutputDir,
  );
  imageFallbackPublicationFiles = await optimizeLargeImageFallbacks(
    imageFallbackPublicationFiles,
  );
  if (!imageFallbackPublicationFiles.length) {
    throw new Error("No validated image fallbacks are staged for publication.");
  }
  if (!uploadEnabled) {
    console.log(
      `Validated ${imageFallbackPublicationFiles.length} staged image fallback(s); upload skipped.`,
    );
    return;
  }

  for (const target of ftpTargets) {
    try {
      const password = await readTargetPassword(target);
      await publishImageFallbackFiles(target, password, { strict: true });
    } catch (error) {
      if (target.required) throw error;
      console.error(`Optional image mirror ${target.name} failed: ${describeRefreshError(error)}`);
    }
  }
}

async function deployCurrentCatalogueCompression() {
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
  const expectedGeneratedAt = snapshot.generated_at || "";
  const productCount = Array.isArray(snapshot.products) ? snapshot.products.length : 0;
  if (!expectedGeneratedAt || productCount < minimumProducts) {
    throw new Error("Local catalogue data is not valid for compression-only publication.");
  }

  const timestampedFiles = [
    metaPath,
    runtimePath,
    bootstrapPath,
    priceChangesJsonPath,
    priceChangesPreviewPath,
    catalogHealthPath,
  ];
  for (const filePath of timestampedFiles) {
    const data = JSON.parse(await readFile(filePath, "utf8"));
    if (data.generated_at !== expectedGeneratedAt) {
      throw new Error(`Local catalogue timestamp mismatch in ${filePath}.`);
    }
  }
  if (existsSync(dailyBargainPath)) {
    const bargain = JSON.parse(await readFile(dailyBargainPath, "utf8"));
    if (!bargain.generated_at || !bargain.catalog_generated_at) {
      throw new Error("Local daily bargain is incomplete.");
    }
  }

  compressedPublicationFiles = await writeCatalogueCompressionVariants();
  if (!uploadEnabled) {
    console.log("Compression-only upload skipped because --no-upload was passed.");
    return;
  }

  for (const target of ftpTargets) {
    try {
      const targetCatalogUrl = target.publicCatalogUrl || publicDataUrl(target, "catalog.json");
      const publicMeta = await fetchPublicJson(
        targetCatalogUrl.replace(/catalog\.json$/u, "catalog-meta.json"),
      );
      if (publicMeta.generated_at !== expectedGeneratedAt) {
        throw new Error(
          `Public catalogue ${publicMeta.generated_at || "unknown"} does not match local ${expectedGeneratedAt}.`,
        );
      }

      const password = await readTargetPassword(target);
      for (const file of compressedPublicationFiles) {
        await publishDataFile(file.filePath, file.remoteName, target, password);
      }
      await verifyCompressedDataDelivery(target, expectedGeneratedAt);
    } catch (error) {
      if (target.required) throw error;
      console.error(`Optional compression mirror ${target.name} failed: ${error.message}`);
    }
  }
}

async function refreshCatalog() {
  reportedImageIds = await fetchReportedImageIds();
  const previousSnapshotPath = await preparePreviousSnapshot();
  if (foodPageOnly) {
    await buildFoodPageFallback(remoteRefreshHosts[0] || "local", previousSnapshotPath);
  } else {
    try {
      if (remoteRefreshHosts.length) {
        await buildSnapshotOnRemoteHosts(remoteRefreshHosts, previousSnapshotPath);
      } else {
        await runNodeScript("scripts/build-catalog-snapshot.mjs", {
          POSOKANEI_SNAPSHOT_OUT: snapshotPath,
          POSOKANEI_META_OUT: metaPath,
          POSOKANEI_RUNTIME_OUT: runtimePath,
          POSOKANEI_BOOTSTRAP_OUT: bootstrapPath,
          POSOKANEI_PRICE_CHANGES_OUT: priceChangesPath,
          POSOKANEI_PRICE_CHANGES_JSON_OUT: priceChangesJsonPath,
          POSOKANEI_PRICE_CHANGES_PREVIEW_OUT: priceChangesPreviewPath,
          POSOKANEI_PREVIOUS_SNAPSHOT: previousSnapshotPath,
        }).catch(error => { error.refreshStage = "source_fetch"; throw error; });
      }
    } catch (error) {
      const rechecked = await recoverSourceFailure(error, previousSnapshotPath);
      if (rechecked) return;
    }
  }

  const previousSnapshot = JSON.parse(await readFile(previousSnapshotPath, "utf8"));
  const candidate = JSON.parse(await readFile(snapshotPath, "utf8"));
  if (fullCatalogueOnly && candidate.partial_refresh) {
    throw new Error("The publisher requires a full catalogue. The source returned a partial snapshot.");
  }
  let snapshot = candidate;
  if (!candidate.partial_refresh) {
    try {
      if (!Array.isArray(candidate.products) || candidate.products.length < minimumProducts) {
        throw Object.assign(new Error(`Snapshot guard failed: expected at least ${minimumProducts} products.`),
          { code: "catalog_contraction_blocked" });
      }
      const prepared = prepareRetailerOutage(previousSnapshot, candidate, { fullCatalogueOnly });
      await verifyCatalogPublication(previousSnapshotPath, candidate, prepared.comparisonPrevious);
      snapshot = prepared.snapshot;
    } catch (error) {
      if (fullCatalogueOnly || !retailerDatabase || !guardedSourceCodes.has(error.code)) throw error;
      if (await recoverSourceFailure(error, previousSnapshotPath)) return;
      snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    }
  }
  if (!Array.isArray(snapshot.products) || snapshot.products.length < minimumProducts) {
    throw new Error(`Snapshot guard failed: expected at least ${minimumProducts} products.`);
  }
  const partial = snapshot.partial_refresh;
  const productCount = snapshot.products.length;
  if (snapshot.availability && !partial) {
    const metadata = JSON.parse(await readFile(metaPath, "utf8"));
    metadata.availability = snapshot.availability;
    metadata.stats.total_products = productCount;
    metadata.stats.active_products = productCount;
    snapshot.stats = { ...snapshot.stats, total_products: productCount, active_products: productCount };
    await writeFile(snapshotPath, `${JSON.stringify(snapshot)}\n`);
    await writeFile(metaPath, `${JSON.stringify(metadata)}\n`);
    await writeCatalogBootstrap(await writeRuntimeCatalog(snapshot, runtimePath), bootstrapPath);
    console.log(`Catalogue availability: ${snapshot.availability.unavailable_retailers.map((r) => r.name).join(", ")} has no current prices; ${snapshot.availability.retained_unpriced_products} product identities retained without prices.`);
  }
  const catalogHealth = await writeCatalogHealthSnapshot(
    snapshot,
    previousSnapshot,
    catalogHealthPath,
  );

  console.log(
    `Snapshot ready: ${productCount.toLocaleString("en-US")} products generated_at=${snapshot.generated_at}`,
  );
  console.log(
    `Catalogue health ready: ${catalogHealth.current.total_offers.toLocaleString("en-US")} `
    + `active product-chain offers across ${catalogHealth.current.retailers.length} chains.`,
  );
  const productDetails = await writeProductDetailsJsonl(snapshot, productDetailsPath);
  detailVerificationProductId = productDetails.verificationProductId;
  console.log(
    `Wrote ${productDetails.count.toLocaleString("en-US")} product-detail records `
    + `(${productDetails.bytes.toLocaleString("en-US")} bytes).`,
  );
  try {
    await runNodeScript("scripts/generate-daily-bargain.mjs", {
      POSOKANEI_BARGAIN_CATALOG: snapshotPath,
      POSOKANEI_BARGAIN_OUT: dailyBargainPath,
      ...(snapshot.collection_method === "firefox_fallback" ? { POSOKANEI_BARGAIN_REFRESH_ONLY: "1" } : {}),
    });
  } catch (error) {
    console.error(`Daily bargain generation failed; keeping the previous pick: ${error.message}`);
  }

  compressedPublicationFiles = await writeCatalogueCompressionVariants();

  await writeRefreshStatus({
    status: partial ? "partial" : "ok",
    checked_at: new Date().toISOString(),
    generated_at: partial?.last_full_refresh_at || snapshot.generated_at,
    ...(partial ? { published_at: snapshot.generated_at, partial_refresh: partial } : {}),
    product_count: productCount,
    ...(snapshot.collection_method && !partial ? { collection_method: snapshot.collection_method } : {}),
    ...(snapshot.fallback_reason && !partial ? { fallback_reason: snapshot.fallback_reason } : {}),
    retry_after_seconds: 3600,
  });

  publicationReceiptReady = true;
  if (uploadEnabled) {
    await publishRefreshTargets({
      targets: ftpTargets,
      publishCatalog: async (target) => {
        await publishRefreshToTarget(target, snapshot.generated_at);
        if (!partial && target === primaryTarget && snapshot.source === "https://api.posokanei.gov.gr") {
          await run("python3", ["scripts/stage-catalogue-archive.py", archiveSpool, snapshotPath])
            .catch(error => console.error(`Could not queue daily catalogue: ${error.message}`));
        }
      },
      publishImages: async (target) => {
        if (partial) return;
        imagePreparation ??= prepareImagesForPublication();
        await imagePreparation;
        const password = await readTargetPassword(target);
        await publishImageFallbackFiles(target, password, { budgetMs: 120000 });
      },
      onMirrorError: (target, error) => {
        console.error(`Optional catalogue mirror ${target.name} failed: ${describeRefreshError(error)}`);
      },
      onImageError: (target, error) => {
        console.error(`Optional image maintenance ${target.name} failed: ${describeRefreshError(error)}`);
      },
    });
  } else {
    console.log("Upload skipped because --no-upload was passed.");
  }
}

async function verifyCatalogPublication(previousSnapshotPath, snapshot, comparisonPrevious = null) {
  if (process.env.POSOKANEI_ALLOW_CATALOG_CONTRACTION === "1") {
    await rm(contractionStatePath, { force: true });
    await rm(coverageStatePath, { force: true });
    console.log("Catalogue publication guards bypassed by explicit configuration.");
    return;
  }

  const previous = comparisonPrevious || JSON.parse(await readFile(previousSnapshotPath, "utf8"));
  const productCount = Array.isArray(snapshot?.products) ? snapshot.products.length : 0;
  const previousCount = Array.isArray(previous?.products) ? previous.products.length : 0;
  const coverageAssessment = evaluateCatalogCoverage({
    previousSnapshot: previous,
    nextSnapshot: snapshot,
    maximumRootDropRatio: maximumRootCategoryDropRatio,
    maximumRetailerDropRatio,
    maximumOfferDropRatio,
  });
  const pendingCoverageState = await readJsonIfPresent(coverageStatePath);
  const coverageBaselineAssessment = evaluateCoverageBaselineConfirmation({
    coverageAssessment,
    pendingState: pendingCoverageState,
    requiredConfirmations: requiredCoverageConfirmations,
    minimumAgeMs: coverageConfirmationMinimumAgeMs,
    toleranceRatio: coverageConfirmationToleranceRatio,
    observedAt: new Date().toISOString(),
    approvedRetailerBaselines,
  });
  await writeJsonState(coverageStatePath, coverageBaselineAssessment.nextState);

  if (!coverageAssessment.allow && !coverageBaselineAssessment.allow) {
    throw publicationGuardError(
      "catalog_coverage_degraded",
      {
        ...coverageAssessment,
        baselineConfirmation: coverageBaselineAssessment,
      },
      `Catalogue source coverage degraded: ${formatCoverageAnomalies(
        coverageAssessment.anomalies,
      )}. The current live catalogue was retained.`,
    );
  }
  if (!coverageAssessment.allow) {
    const confirmationLabel = coverageBaselineAssessment.reason === "approved-retailer-baseline"
      ? "approved for this exact retailer count"
      : `confirmed across ${coverageBaselineAssessment.confirmations} stable snapshots`;
    console.log(
      `Retailer coverage baseline ${confirmationLabel}: ${formatCoverageAnomalies(
        coverageAssessment.anomalies,
      )}.`,
    );
  }

  const pendingState = await readJsonIfPresent(contractionStatePath);
  const assessment = evaluateCatalogContraction({
    previousCount,
    nextCount: productCount,
    pendingState,
    maximumDropRatio: maximumCatalogDropRatio,
    requiredConfirmations: requiredContractionConfirmations,
    toleranceRatio: contractionToleranceRatio,
  });

  if (assessment.nextState) {
    const now = new Date().toISOString();
    const continuesPendingContraction = assessment.confirmations > 1;
    await mkdir(dirname(contractionStatePath), { recursive: true });
    await writeFile(
      contractionStatePath,
      `${JSON.stringify({
        ...assessment.nextState,
        first_seen_at: continuesPendingContraction
          ? pendingState?.first_seen_at || now
          : now,
        last_seen_at: now,
        generated_at: snapshot.generated_at || "",
      }, null, 2)}\n`,
      "utf8",
    );
  } else {
    await rm(contractionStatePath, { force: true });
  }

  if (!assessment.allow) {
    const percent = Math.round(assessment.dropRatio * 1000) / 10;
    throw publicationGuardError(
      "catalog_contraction_blocked",
      assessment,
      `Catalogue contraction pending confirmation: ${productCount} products versus `
      + `${previousCount} previously (${percent}% lower). Manual approval is required; `
      + "the current live catalogue was retained.",
    );
  }

  if (assessment.reason === "confirmed-contraction") {
    console.log(
      `Catalogue contraction confirmed by ${assessment.confirmations} complete snapshots: `
      + `${previousCount} -> ${productCount} products.`,
    );
  }
}

function publicationGuardError(code, diagnostics, message) {
  const error = new Error(message);
  error.code = code;
  error.refreshDiagnostics = diagnostics;
  return error;
}

function formatCoverageAnomalies(anomalies) {
  return anomalies
    .slice(0, 4)
    .map((anomaly) => {
      const percent = Math.round(Number(anomaly.drop_ratio || 0) * 1000) / 10;
      return `${anomaly.name} ${anomaly.previous_count}->${anomaly.next_count} (-${percent}%)`;
    })
    .join(", ");
}

async function readJsonIfPresent(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function writeJsonState(filePath, state) {
  if (!state) {
    await rm(filePath, { force: true });
    return;
  }
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function buildSnapshotOnRemoteHosts(hosts, previousSnapshotPath) {
  const runId = `${new Date().toISOString()}-${process.pid}`;
  return tryRefreshHosts(hosts, async (host, index) => {
    console.log(`Building catalogue snapshot on ${host}...`);
    if (downloadOnlyHosts.has("*") || downloadOnlyHosts.has(host)) await buildOnDownloadOnlyHost(host, previousSnapshotPath);
    else await buildSnapshotOnRemoteHost(host, previousSnapshotPath);
    catalogueSourceHost = host;
    await saveRunnerDiagnostic({ run_id: runId, runner: index + 1, host, status: "ok", observed_at: new Date().toISOString() });
    console.log(`Catalogue snapshot built on ${host}.`);
  }, async (host, index, error, assessment) => {
    const record = runnerFailureRecord(host, error, { runId, runner: index + 1 });
    if (assessment) {
      record.assessment = assessment;
      console.error(assessment);
    }
    await saveRunnerDiagnostic(record);
    console.error(`Refresh runner ${host} failed: ${describeRefreshError(error)}`);
  }, { stopOnUpstreamFailure: fullCatalogueOnly || Boolean(retailerDatabase) });
}

async function downloadOnHost(host, foodPage = false, firefox = false) {
  const script = await readFile(resolve(projectRoot, firefox ? "scripts/download-firefox-catalog.mjs" : "scripts/download-public-catalog.py"));
  const local = host === "local";
  const interpreter = firefox ? "node" : "python3";
  const options = firefox ? ["--input-type=module", "-", "--collect-firefox"] : ["-", ...(foodPage ? ["--food-page"] : [])];
  const args = local ? options : ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
    "--", host, [interpreter, ...options].join(" ")];
  const packed = await new Promise((accept, reject) => {
    const child = execFile(local ? interpreter : "ssh", args, {
      cwd: projectRoot, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: firefox ? 1500000 : 600000,
    }, (err, stdout, stderr) => {
      if (!err) return accept(stdout);
      const error = new Error(stderr.toString().slice(-2048) || "Catalogue downloader failed.");
      error.refreshStage = "source_fetch";
      error.exitCode = err.code;
      reject(error);
    });
    child.stdin.on("error", () => {}); // execFile reports an unreachable runner on close.
    child.stdin.end(script);
  });
  const raw = JSON.parse(gunzipSync(packed, { maxOutputLength: 256 * 1024 * 1024 }));
  if (firefox) {
    const evidence = resolve(dirname(snapshotPath), "last-firefox-source.json.gz");
    await mkdir(dirname(evidence), { recursive: true });
    await writeFile(evidence + ".tmp", packed);
    await rename(evidence + ".tmp", evidence);
  }
  return raw;
}

function snapshotOutputFiles() {
  return {
    outputPath: snapshotPath, metaOutputPath: metaPath, runtimeOutputPath: runtimePath,
    bootstrapOutputPath: bootstrapPath, priceChangesOutputPath: priceChangesPath,
    priceChangesJsonOutputPath: priceChangesJsonPath, priceChangesPreviewOutputPath: priceChangesPreviewPath,
  };
}

async function recoverSourceFailure(error, previousSnapshotPath) {
  const code = refreshErrorCode(error);
  const browserHost = process.env.POSOKANEI_FIREFOX_FALLBACK_HOST;
  if (browserHost && canUseFirefoxFallback(code)) {
    console.log(`Usual catalogue download failed (${code}); collecting the full catalogue in regular Firefox.`);
    await buildOnDownloadOnlyHost(browserHost, previousSnapshotPath, code);
    catalogueSourceHost = browserHost;
    return;
  }
  if (process.env.POSOKANEI_ALLOW_ARCHIVE_FALLBACK === "1" &&
      ["upstream_http_403", "refresh_runners_failed"].includes(code)) {
    try {
      await buildArchiveFallback(previousSnapshotPath, snapshotOutputFiles());
      return;
    } catch (archiveError) {
      console.error(`Daily archive unavailable: ${archiveError.message}`);
    }
  }
  if (fullCatalogueOnly) throw error;
  if (retailerDatabase && (code.startsWith("upstream_") || code === "refresh_runners_failed" || guardedSourceCodes.has(code))) {
    const dir = await mkdtemp(resolve(dirname(previousSnapshotCachePath), "retailer-refresh-"));
    let receipt;
    try {
      const file = resolve(dir, "catalog.json");
      const previous = JSON.parse(await readFile(previousSnapshotPath, "utf8"));
      let priorReceipt;
      let priorArgs = [];
      if (previous.partial_refresh?.source_kind === "retailer_storefront") {
        priorReceipt = await fetchPublicJson(publicCatalogUrl.replace(/catalog\.json$/, "refresh-status.json"));
        if (isPublishedPartialReceipt(priorReceipt, previous) && priorReceipt.retailer_recheck) {
          const priorFile = resolve(dir, "retailer-check.json");
          await writeFile(priorFile, JSON.stringify(priorReceipt.retailer_recheck));
          priorArgs = ["--previous-check", priorFile];
        }
      }
      await run(process.env.POSOKANEI_RETAILER_PYTHON || "python3", [
        resolve(projectRoot, "scripts/verified-retailer-refresh.py"), previousSnapshotPath, retailerDatabase, file, ...priorArgs,
      ], { env: { ...process.env, PYTHONPATH: process.env.POSOKANEI_PRICEFEED_SRC || process.env.PYTHONPATH || "" } });
      const merged = JSON.parse(await readFile(file, "utf8"));
      merged.partial_refresh.full_refresh_error_code = code;
      const recheck = retailerRecheck(previous, merged);
      if (recheck && isPublishedPartialReceipt(priorReceipt, previous)) {
        receipt = { status: "partial", checked_at: new Date().toISOString(), generated_at: previous.partial_refresh.last_full_refresh_at,
          published_at: previous.generated_at, partial_refresh: previous.partial_refresh, retailer_recheck: recheck,
          full_refresh_error_code: code, product_count: previous.products.length, retry_after_seconds: 3600 };
      } else {
        await writeSnapshotFiles(merged, previous, snapshotOutputFiles());
        return;
      }
    } catch (retailerError) {
      console.error(`Verified retailer fallback unavailable: ${retailerError.message}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    if (receipt) {
      await publishRetailerRecheck(receipt);
      return true;
    }
  }
  const transient = error.refreshDiagnostics?.runners?.find(r => transientSourceCodes.has(r.error_code));
  if (!transient && !transientSourceCodes.has(code)) throw error;
  try {
    await buildFoodPageFallback(remoteRefreshHosts[(transient?.runner || 1) - 1] || "local", previousSnapshotPath);
  } catch (foodError) {
    console.error(`Food-page fallback unavailable: ${foodError.message}`);
    throw error;
  }
}

async function publishRetailerRecheck(receipt) {
  const path = refreshStatusPath + ".recheck";
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(receipt) + "\n");
  if (uploadEnabled) {
    for (const target of ftpTargets) {
      try {
        const url = target.publicCatalogUrl || publicDataUrl(target, "catalog.json");
        const statusUrl = url.replace(/catalog\.json$/, "refresh-status.json");
        const [meta, previous] = await Promise.all([
          fetchPublicJson(url.replace(/catalog\.json$/, "catalog-meta.json")), fetchPublicJson(statusUrl),
        ]);
        if (!isPublishedPartialReceipt(receipt, meta) || !isPublishedPartialReceipt(previous, meta)) {
          throw new Error("The published catalogue and receipt do not match the retailer check.");
        }
        if (previous.retailer_recheck && !recheckTimesAdvance(previous.retailer_recheck, receipt.retailer_recheck)) {
          console.log("No newer retailer observations for this receipt.");
          continue;
        }
        await publishDataFile(path, "refresh-status.json", target, await readTargetPassword(target));
        const live = await fetchPublicJson(statusUrl);
        if (live.checked_at !== receipt.checked_at || !isPublishedPartialReceipt(live, meta) ||
            JSON.stringify(live.retailer_recheck) !== JSON.stringify(receipt.retailer_recheck)) {
          throw new Error("Public retailer check receipt did not match the new observations.");
        }
      } catch (error) {
        if (target.required) throw error;
        console.error(`Optional mirror retailer check failed: ${error.message}`);
      }
    }
  }
  console.log(`Retailer check: ${receipt.retailer_recheck.matched_offers} confirmed prices, zero changes, ${(await stat(path)).size} receipt bytes.`);
}

async function buildFoodPageFallback(host, previousSnapshotPath) {
  const pages = await downloadOnHost(host, true);
  const observedAt = new Date().toISOString();
  const previous = JSON.parse(await readFile(previousSnapshotPath, "utf8"));
  const merged = mergeFoodPages(previous, pages, observedAt);
  if (!merged) throw new Error("Food page contained no newer matching Greek offers.");
  console.log(`Food page updated ${merged.partial_refresh.updated_offers} offers; ${merged.partial_refresh.changed_prices} changed prices.`);
  await writeSnapshotFiles(merged, previous, snapshotOutputFiles());
}

async function buildOnDownloadOnlyHost(host, previousSnapshotPath, fallbackReason = "") {
  const raw = await downloadOnHost(host, false, Boolean(fallbackReason));
  raw.collection_method = fallbackReason ? "firefox_fallback" : "direct_api";
  const previous = JSON.parse(await readFile(previousSnapshotPath, "utf8"));
  if (fallbackReason) {
    raw.fallback_reason = fallbackReason;
    raw.comparison_base_generated_at = previous.generated_at;
  }
  await writeSnapshotFiles(reconcileFullCatalogue(raw, previous), previous, snapshotOutputFiles());
  prepareDownloadHostImages = true;
}

async function prepareImagesForPublication() {
  let featured = [];
  try {
    const pick = await readJsonIfPresent(dailyBargainPath);
    if (pick) {
      const result = await stageDailyBargainImages({
        pick, host: catalogueSourceHost, proxyUrls: imageProxyUrlsForTargets(), outputDirectory: imageFallbackOutputDir,
      });
      featured = await optimizeLargeImageFallbacks(result.files);
      for (const failure of result.failures) {
        console.error(`Daily bargain image unavailable for ${failure.id}: ${failure.error}`);
      }
    }
  } catch (error) {
    console.error(`Daily bargain image preparation failed: ${error.message}`);
  }
  if (prepareDownloadHostImages) {
    try {
      await prepareLocalImages();
    } catch (error) {
      console.error(`General image scan failed: ${error.message}`);
    }
  }
  const featuredNames = new Set(featured.map(file => file.fileName));
  imageFallbackPublicationFiles = [
    ...featured,
    ...imageFallbackPublicationFiles.filter(file => !featuredNames.has(file.fileName)),
  ];
}

async function prepareLocalImages() {
  const state = await readImageFallbackState();
  await runNodeScript("scripts/catalog-image-fallbacks.mjs", {
    POSOKANEI_IMAGE_SNAPSHOT: snapshotPath, POSOKANEI_IMAGE_PREVIEW: priceChangesPreviewPath,
    POSOKANEI_IMAGE_CHANGES: priceChangesJsonPath, POSOKANEI_IMAGE_BOOTSTRAP: bootstrapPath,
    POSOKANEI_IMAGE_FALLBACK_OUT: imageFallbackOutputDir, POSOKANEI_IMAGE_FALLBACK_SUMMARY: imageFallbackSummaryPath,
    POSOKANEI_IMAGE_PROXY_URLS: imageProxyUrlsForTargets().join(","),
    POSOKANEI_IMAGE_FORCE_IDS: [process.env.POSOKANEI_IMAGE_FORCE_IDS, ...reportedImageIds].filter(Boolean).join(","),
    POSOKANEI_IMAGE_FALLBACK_CURSOR: String(state.catalogCursor),
    POSOKANEI_IMAGE_RECENT_CURSOR: String(state.recentCursor),
  });
  const summary = JSON.parse(await readFile(imageFallbackSummaryPath, "utf8"));
  imageFallbackPublicationFiles = await optimizeLargeImageFallbacks(normalizeImageFallbackFiles(summary.files, imageFallbackOutputDir));
  await writeImageFallbackState({ catalogCursor: summary.next_cursor, recentCursor: summary.next_recent_cursor });
}

async function saveRunnerDiagnostic(record) {
  try {
    await appendRunnerDiagnostic(runnerDiagnosticsPath, record);
  } catch {
    // Preserve the diagnostic in the private launchd log if the journal is unwritable.
    console.error(`Could not append runner diagnostic; local log fallback: ${JSON.stringify(record)}`);
  }
}

async function buildSnapshotOnRemoteHost(host, previousSnapshotPath) {
  const remoteDir = `/tmp/posokanei-basket-refresh-${Date.now()}`;
  const remoteScriptsDir = `${remoteDir}/scripts`;
  const remoteSrcDir = `${remoteDir}/src`;
  const remoteScript = `${remoteScriptsDir}/build-catalog-snapshot.mjs`;
  const remoteRuntimeModule = `${remoteScriptsDir}/catalog-runtime.mjs`;
  const remoteBootstrapModule = `${remoteScriptsDir}/catalog-bootstrap.mjs`;
  const remotePriceExportModule = `${remoteScriptsDir}/price-change-export.mjs`;
  const remotePriceHistoryModule = `${remoteScriptsDir}/price-change-history.mjs`;
  const remoteImageFallbackScript = `${remoteScriptsDir}/catalog-image-fallbacks.mjs`;
  const remoteDemoBasket = `${remoteSrcDir}/demoBasket.js`;
  const remotePackage = `${remoteDir}/package.json`;
  const remoteSnapshot = `${remoteDir}/catalog.json`;
  const remoteMeta = `${remoteDir}/catalog-meta.json`;
  const remoteRuntime = `${remoteDir}/catalog-runtime.json`;
  const remoteBootstrap = `${remoteDir}/catalog-bootstrap.json`;
  const remotePriceChanges = `${remoteDir}/price-changes.csv`;
  const remotePriceChangesJson = `${remoteDir}/price-changes.json`;
  const remotePriceChangesPreview = `${remoteDir}/price-changes-preview.json`;
  const remotePreviousSnapshot = `${remoteDir}/catalog-previous.json`;
  const remoteImageFallbackDir = `${remoteDir}/image-fallbacks`;
  const remoteImageFallbackSummary = `${remoteDir}/image-fallback-summary.json`;
  const sshOptions = [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
  ];

  await mkdir(dirname(snapshotPath), { recursive: true });
  await mkdir(dirname(metaPath), { recursive: true });
  await mkdir(dirname(runtimePath), { recursive: true });
  await mkdir(dirname(bootstrapPath), { recursive: true });
  await mkdir(dirname(priceChangesPath), { recursive: true });
  await mkdir(dirname(priceChangesJsonPath), { recursive: true });
  await mkdir(dirname(priceChangesPreviewPath), { recursive: true });

  let stage = "runner_setup";
  try {
    await run("ssh", [
      ...sshOptions,
      host,
      `rm -rf ${shellQuote(remoteDir)} && mkdir -p ${shellQuote(remoteScriptsDir)} ${shellQuote(remoteSrcDir)}`,
    ]);
    stage = "runner_upload";
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "scripts/build-catalog-snapshot.mjs"),
      `${host}:${remoteScript}`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "scripts/write-snapshot-files.mjs"),
      resolve(projectRoot, "scripts/catalog-snapshot-coverage.mjs"),
      `${host}:${remoteScriptsDir}/`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "scripts/catalog-runtime.mjs"),
      `${host}:${remoteRuntimeModule}`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "scripts/catalog-bootstrap.mjs"),
      `${host}:${remoteBootstrapModule}`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "scripts/price-change-export.mjs"),
      `${host}:${remotePriceExportModule}`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "scripts/price-change-history.mjs"),
      `${host}:${remotePriceHistoryModule}`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "scripts/catalog-image-fallbacks.mjs"),
      `${host}:${remoteImageFallbackScript}`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "src/demoBasket.js"),
      `${host}:${remoteDemoBasket}`,
    ]);
    await run("scp", [
      ...sshOptions,
      resolve(projectRoot, "package.json"),
      `${host}:${remotePackage}`,
    ]);
    // Check access before transferring the large previous catalogue. Use the
    // exact same request client as the crawl, with no price or timestamp writes.
    stage = "source_probe";
    await run("ssh", [
      ...sshOptions, host, `node ${shellQuote(remoteScript)} --probe-only`,
    ], { quiet: true });
    stage = "runner_upload";
    if (previousSnapshotPath) {
      await run("scp", [
        ...sshOptions,
        previousSnapshotPath,
        `${host}:${remotePreviousSnapshot}`,
      ]);
    }
    stage = "source_fetch";
    await run("ssh", [
      ...sshOptions,
      host,
      [
        `POSOKANEI_SNAPSHOT_OUT=${shellQuote(remoteSnapshot)}`,
        `POSOKANEI_META_OUT=${shellQuote(remoteMeta)}`,
        `POSOKANEI_RUNTIME_OUT=${shellQuote(remoteRuntime)}`,
        `POSOKANEI_BOOTSTRAP_OUT=${shellQuote(remoteBootstrap)}`,
        `POSOKANEI_PRICE_CHANGES_OUT=${shellQuote(remotePriceChanges)}`,
        `POSOKANEI_PRICE_CHANGES_JSON_OUT=${shellQuote(remotePriceChangesJson)}`,
        `POSOKANEI_PRICE_CHANGES_PREVIEW_OUT=${shellQuote(remotePriceChangesPreview)}`,
        ...(previousSnapshotPath
          ? [`POSOKANEI_PREVIOUS_SNAPSHOT=${shellQuote(remotePreviousSnapshot)}`]
          : []),
        `node ${shellQuote(remoteScript)}`,
      ].join(" "),
    ]);
    try {
      const imageFallbackState = await readImageFallbackState();
      await run("ssh", [
        ...sshOptions,
        host,
        [
          `POSOKANEI_IMAGE_SNAPSHOT=${shellQuote(remoteSnapshot)}`,
          `POSOKANEI_IMAGE_PREVIEW=${shellQuote(remotePriceChangesPreview)}`,
          `POSOKANEI_IMAGE_CHANGES=${shellQuote(remotePriceChangesJson)}`,
          `POSOKANEI_IMAGE_BOOTSTRAP=${shellQuote(remoteBootstrap)}`,
          `POSOKANEI_IMAGE_FALLBACK_OUT=${shellQuote(remoteImageFallbackDir)}`,
          `POSOKANEI_IMAGE_FALLBACK_SUMMARY=${shellQuote(remoteImageFallbackSummary)}`,
          `POSOKANEI_IMAGE_PROXY_URLS=${shellQuote(imageProxyUrlsForTargets().join(","))}`,
          `POSOKANEI_IMAGE_FALLBACK_CURSOR=${shellQuote(String(imageFallbackState.catalogCursor))}`,
          `POSOKANEI_IMAGE_RECENT_CURSOR=${shellQuote(String(imageFallbackState.recentCursor))}`,
          ...optionalRemoteImageEnvironment(),
          `node ${shellQuote(remoteImageFallbackScript)}`,
        ].join(" "),
      ]);
      await mkdir(dirname(imageFallbackSummaryPath), { recursive: true });
      await run("scp", [
        ...sshOptions,
        `${host}:${remoteImageFallbackSummary}`,
        imageFallbackSummaryPath,
      ]);
      const imageSummary = JSON.parse(await readFile(imageFallbackSummaryPath, "utf8"));
      await rm(imageFallbackOutputDir, { recursive: true, force: true });
      await run("scp", [
        ...sshOptions,
        "-r",
        `${host}:${remoteImageFallbackDir}`,
        imageFallbackOutputDir,
      ]);
      imageFallbackPublicationFiles = normalizeImageFallbackFiles(
        imageSummary.files,
        imageFallbackOutputDir,
      );
      imageFallbackPublicationFiles = await optimizeLargeImageFallbacks(
        imageFallbackPublicationFiles,
      );
      await writeImageFallbackState({
        catalogCursor: imageSummary.next_cursor,
        recentCursor: imageSummary.next_recent_cursor,
      });
      console.log(
        `Prepared ${imageFallbackPublicationFiles.length} new official image fallback(s); `
        + `${Number(imageSummary.available || 0)} candidates were already available.`,
      );
    } catch (error) {
      imageFallbackPublicationFiles = [];
      console.error(`Image fallback scan skipped: ${describeRefreshError(error)}`);
    }
    stage = "runner_download";
    await run("scp", [...sshOptions, `${host}:${remoteSnapshot}`, snapshotPath]);
    await run("scp", [...sshOptions, `${host}:${remoteMeta}`, metaPath]);
    await run("scp", [...sshOptions, `${host}:${remoteRuntime}`, runtimePath]);
    await run("scp", [...sshOptions, `${host}:${remoteBootstrap}`, bootstrapPath]);
    await run("scp", [...sshOptions, `${host}:${remotePriceChanges}`, priceChangesPath]);
    await run("scp", [...sshOptions, `${host}:${remotePriceChangesJson}`, priceChangesJsonPath]);
    await run("scp", [
      ...sshOptions,
      `${host}:${remotePriceChangesPreview}`,
      priceChangesPreviewPath,
    ]);
  } catch (error) {
    error.refreshStage = stage;
    throw error;
  } finally {
    await run("ssh", [...sshOptions, host, `rm -rf ${shellQuote(remoteDir)}`], {
      allowFailure: true,
      quiet: true,
    });
  }
}

async function preparePreviousSnapshot() {
  await mkdir(dirname(previousSnapshotCachePath), { recursive: true });
  if (configuredPreviousSnapshotPath) {
    const configuredCandidate = await readSnapshotCandidate(configuredPreviousSnapshotPath);
    if (!configuredCandidate) {
      throw new Error(
        `Configured previous catalogue is invalid: ${configuredPreviousSnapshotPath}`,
      );
    }
    await writeFile(previousSnapshotCachePath, configuredCandidate.raw, "utf8");
    console.log(
      `Using configured catalogue ${configuredCandidate.snapshot.generated_at} for price comparison.`,
    );
    return previousSnapshotCachePath;
  }

  const validatorPath = previousSnapshotCachePath + ".validator";
  const validator = retailerDatabase && await readJsonIfPresent(validatorPath);
  let etag;
  if (validator?.url === publicCatalogUrl && validator.etag) {
    const cached = await readSnapshotCandidate(previousSnapshotCachePath);
    if (cached && createHash("sha256").update(cached.raw).digest("hex") === validator.sha256) etag = validator.etag;
  }

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(cacheBustUrl(publicCatalogUrl), {
        headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) },
        signal: AbortSignal.timeout(90000),
      });
      if (response.status === 304 && etag) {
        console.log("Public catalogue confirmed the cached baseline is current.");
        return previousSnapshotCachePath;
      }
      if (!response.ok) {
        const error = new Error(`catalogue returned HTTP ${response.status}`);
        error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        throw error;
      }
      const raw = await response.text();
      const snapshot = parseSnapshotCandidate(raw);
      await writeFile(previousSnapshotCachePath, raw, "utf8");
      if (retailerDatabase && response.headers.get("etag")) {
        await writeJsonState(validatorPath, { url: publicCatalogUrl, etag: response.headers.get("etag"),
          sha256: createHash("sha256").update(raw).digest("hex") }).catch(() => {});
      }
      console.log(`Downloaded public catalogue ${snapshot.generated_at} for price comparison.`);
      return previousSnapshotCachePath;
    } catch (error) {
      if (attempt < 3 && (error.retryable || error instanceof TypeError ||
          ["AbortError", "TimeoutError"].includes(error.name))) {
        console.error(`Previous public catalogue check failed on attempt ${attempt}/3; retrying: ${error.message}`);
        await sleep(attempt * 2000);
        continue;
      }
      const failure = new Error(
        `Could not verify the previous public catalogue; refresh stopped before publication: ${error.message}`,
        { cause: error },
      );
      failure.refreshStage = "catalog_preflight";
      throw failure;
    }
  }
}

async function readSnapshotCandidate(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    return { raw, snapshot: parseSnapshotCandidate(raw) };
  } catch {
    return null;
  }
}

function parseSnapshotCandidate(raw) {
  const snapshot = JSON.parse(raw);
  const productCount = Array.isArray(snapshot?.products) ? snapshot.products.length : 0;
  if (productCount < minimumProducts) {
    throw new Error(`previous catalogue contains only ${productCount} products`);
  }
  return snapshot;
}

async function recordRefreshFailure(error) {
  const previous = await readPreviousSnapshotSummary();
  const status = {
    status: "failed",
    checked_at: new Date().toISOString(),
    generated_at: previous.generated_at || "",
    product_count: previous.product_count || 0,
    error: describeRefreshError(error),
    error_code: refreshErrorCode(error),
    ...(error?.refreshDiagnostics
      ? { diagnostics: compactRefreshDiagnostics(error.refreshDiagnostics) }
      : {}),
    retry_after_seconds: 3600,
  };
  // Keep the validated generation resumable if credential access or upload fails.
  const failurePath = publicationReceiptReady ? refreshStatusPath + ".failure" : refreshStatusPath;
  await writeJsonState(failurePath, status);

  if (!uploadEnabled) return;

  for (const target of ftpTargets) {
    try {
      const password = await readTargetPassword(target);
      await publishDataFile(failurePath, "refresh-status.json", target, password);
    } catch (uploadError) {
      console.error(
        `Could not upload refresh failure status to ${target.name}: `
        + describeRefreshError(uploadError),
      );
    }
  }
}

function compactRefreshDiagnostics(diagnostics) {
  if (Array.isArray(diagnostics?.runners)) return diagnostics;
  if (Array.isArray(diagnostics?.anomalies)) {
    const baseline = diagnostics?.baselineConfirmation;
    return {
      reason: diagnostics.reason || "coverage-degraded",
      anomalies: diagnostics.anomalies.map((anomaly) => ({
        scope: anomaly.scope,
        id: anomaly.id,
        name: anomaly.name,
        previous_count: anomaly.previous_count,
        next_count: anomaly.next_count,
        drop: anomaly.drop,
        drop_ratio: Math.round(Number(anomaly.drop_ratio || 0) * 10000) / 10000,
      })),
      previous_profile: diagnostics.previousProfile,
      candidate_profile: diagnostics.nextProfile,
      ...(baseline
        ? {
            baseline_confirmation: {
              reason: baseline.reason || "retailer-baseline-confirmation-required",
              confirmations: baseline.confirmations || 0,
              required_confirmations: baseline.requiredConfirmations || 0,
              observed_for_seconds: Math.round(Number(baseline.observedForMs || 0) / 1000),
              minimum_age_seconds: Math.round(Number(baseline.minimumAgeMs || 0) / 1000),
            },
          }
        : {}),
    };
  }
  return {
    reason: diagnostics?.reason || "catalog-contraction",
    previous_product_count: diagnostics?.previousCount || 0,
    candidate_product_count: diagnostics?.nextCount || 0,
    drop_ratio: Math.round(Number(diagnostics?.dropRatio || 0) * 10000) / 10000,
    confirmations: diagnostics?.confirmations || 0,
  };
}

async function readPreviousSnapshotSummary() {
  try {
    const response = await fetch(`${publicMetaUrl}?v=${Date.now()}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(30000),
    });
    if (response.ok) {
      const meta = await response.json();
      return snapshotSummaryFromMeta(meta);
    }
  } catch {
    // Fall through to local files when the public metadata is unavailable.
  }

  try {
    const meta = JSON.parse(await readFile(metaPath, "utf8"));
    return snapshotSummaryFromMeta(meta);
  } catch {
    // Fall through to the full snapshot when metadata is unavailable.
  }

  try {
    const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    return {
      generated_at: snapshot.partial_refresh?.last_full_refresh_at || snapshot.generated_at || "",
      product_count: Array.isArray(snapshot.products) ? snapshot.products.length : 0,
    };
  } catch {
    return {};
  }
}

function snapshotSummaryFromMeta(meta) {
  return {
    generated_at: meta?.partial_refresh?.last_full_refresh_at || meta?.generated_at || "",
    product_count: Number(meta?.stats?.active_products || meta?.stats?.total_products || 0) || 0,
  };
}

async function writeRefreshStatus(status) {
  await mkdir(dirname(refreshStatusPath), { recursive: true });
  await writeFile(refreshStatusPath, `${JSON.stringify(status, null, 2)}\n`, "utf8");
}

async function writeCatalogueCompressionVariants() {
  const sources = [
    { filePath: snapshotPath, remoteName: "catalog.json" },
    { filePath: metaPath, remoteName: "catalog-meta.json" },
    { filePath: runtimePath, remoteName: "catalog-runtime.json" },
    { filePath: bootstrapPath, remoteName: "catalog-bootstrap.json" },
    { filePath: priceChangesPath, remoteName: "price-changes.csv" },
    { filePath: priceChangesJsonPath, remoteName: "price-changes.json" },
    { filePath: priceChangesPreviewPath, remoteName: "price-changes-preview.json" },
    { filePath: catalogHealthPath, remoteName: "catalog-health.json" },
    ...(existsSync(dailyBargainPath)
      ? [{ filePath: dailyBargainPath, remoteName: "daily-bargain.json" }]
      : []),
  ];
  const publicationFiles = [];

  for (const source of sources) {
    const variants = await writeCompressedVariants(source.filePath, {
      ...(source.remoteName === "price-changes.json"
        ? { gzipPath: priceChangesGzipPath }
        : {}),
    });
    variants.forEach((variant) => {
      publicationFiles.push({
        ...variant,
        remoteName: `${source.remoteName}.${variant.encoding === "gzip" ? "gz" : "br"}`,
      });
    });
  }

  const rawBytes = new Map();
  publicationFiles.forEach((file) => {
    rawBytes.set(file.remoteName.replace(/\.(?:br|gz)$/u, ""), file.sourceBytes);
  });
  const sourceTotal = [...rawBytes.values()].reduce((sum, value) => sum + value, 0);
  const brotliTotal = publicationFiles
    .filter((file) => file.encoding === "br")
    .reduce((sum, file) => sum + file.bytes, 0);
  const gzipTotal = publicationFiles
    .filter((file) => file.encoding === "gzip")
    .reduce((sum, file) => sum + file.bytes, 0);
  console.log(
    `Wrote ${publicationFiles.length.toLocaleString("en-US")} compressed catalogue files `
    + `(raw ${formatBytes(sourceTotal)}, Brotli ${formatBytes(brotliTotal)}, gzip ${formatBytes(gzipTotal)}).`,
  );
  return publicationFiles;
}

function formatBytes(value) {
  return `${(value / 1024 / 1024).toFixed(2)} MiB`;
}

function loadLocalEnv(envPath) {
  if (!existsSync(envPath)) return;
  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = rawValue
      .replace(/^['"]|['"]$/g, "")
      .replace(/\\n/g, "\n");
  }
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set in the environment or .env.local.`);
  }
  return value;
}

function parseRefreshHosts(value) {
  return String(value || "")
    .split(/[,\s]+/)
    .map((host) => host.trim())
    .filter(Boolean);
}

async function runNodeScript(script, extraEnv = {}) {
  await run(process.execPath, [resolve(projectRoot, script)], {
    cwd: projectRoot,
    env: { ...process.env, ...extraEnv },
  });
}

async function readTargetPassword(target) {
  const directPassword = target.password || "";
  if (directPassword) return directPassword;
  if (!target.keychainService) {
    throw new Error("FTP_PASS or FTP_KEYCHAIN_SERVICE must be set in the environment or .env.local.");
  }
  const { stdout } = await run("/usr/bin/security", [
    "find-generic-password",
    "-s",
    target.keychainService,
    "-a",
    target.user,
    "-w",
  ], { quiet: true });
  const password = stdout.trim();
  if (!password) {
    throw new Error("The FTP password was not found in Keychain and FTP_PASS was not set.");
  }
  return password;
}

async function publishRefreshToTarget(target, expectedGeneratedAt) {
  const { partial_refresh: partial, comparison_base_generated_at: comparedAt } = JSON.parse(await readFile(metaPath, "utf8"));
  if (partial || comparedAt) {
    const url = target.publicCatalogUrl || publicDataUrl(target, "catalog.json");
    const live = await fetchPublicJson(url.replace(/catalog\.json$/, "catalog-meta.json"));
    const base = partial?.base_generated_at || partial?.last_full_refresh_at || comparedAt;
    const mirrorAdvanced = comparedAt && live.generated_at !== expectedGeneratedAt && Date.parse(live.generated_at) > Date.parse(base);
    if (Date.parse(live.generated_at) > Date.parse(expectedGeneratedAt) || mirrorAdvanced ||
        (target.required && ![base, expectedGeneratedAt].includes(live.generated_at))) {
      throw new Error("Published catalogue changed since the update was prepared.");
    }
  }
  const password = await readTargetPassword(target);
  await publishDataFile(snapshotPath, "catalog.json", target, password);
  await publishDataFile(metaPath, "catalog-meta.json", target, password);
  await publishDataFile(runtimePath, "catalog-runtime.json", target, password);
  await publishDataFile(bootstrapPath, "catalog-bootstrap.json", target, password);
  await publishDataFile(priceChangesPath, "price-changes.csv", target, password);
  await publishDataFile(priceChangesJsonPath, "price-changes.json", target, password);
  await publishDataFile(priceChangesPreviewPath, "price-changes-preview.json", target, password);
  await publishDataFile(catalogHealthPath, "catalog-health.json", target, password);
  await publishDataFile(productDetailsPath, "catalog-details.jsonl", target, password);
  if (existsSync(dailyBargainPath)) {
    await publishDataFile(dailyBargainPath, "daily-bargain.json", target, password);
  }
  for (const file of compressedPublicationFiles) {
    await publishDataFile(file.filePath, file.remoteName, target, password);
  }
  // Publish status last so it only announces a refresh after every data file is live.
  await publishDataFile(refreshStatusPath, "refresh-status.json", target, password);
  try {
    await verifyPublicRefreshFiles(expectedGeneratedAt, target);
    await verifyCompressedDataDelivery(target, expectedGeneratedAt);
  } catch (error) {
    error.refreshStage = "catalog_verification";
    throw error;
  }
}

async function publishImageFallbackFiles(target, password, { strict = false, budgetMs = Infinity } = {}) {
  const deadline = performance.now() + budgetMs;
  let published = 0;
  const failures = [];
  let nextIndex = 0;
  const requestedConcurrency = Number(
    process.env.POSOKANEI_IMAGE_UPLOAD_CONCURRENCY || 1,
  );
  const workerCount = Math.max(
    1,
    Math.min(
      4,
      Number.isInteger(requestedConcurrency) ? requestedConcurrency : 1,
      imageFallbackPublicationFiles.length,
    ),
  );

  async function worker() {
    while (nextIndex < imageFallbackPublicationFiles.length) {
      if (performance.now() >= deadline) break;
      const file = imageFallbackPublicationFiles[nextIndex];
      nextIndex += 1;
      try {
        await publishDataFile(
          file.filePath,
          `image-fallbacks/${file.fileName}`,
          target,
          password,
          { attempts: 1, maxTimeSeconds: 30 },
        );
        await verifyPublishedImageFallback(file, target);
        if (strict) await verifyImageProxyFallback(file, target);
        published += 1;
      } catch (error) {
        failures.push({ file, error });
        console.error(
          `Image fallback ${file.id} was not published to ${target.name}: `
          + `${describeRefreshError(error)}`,
        );
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (published) {
    console.log(`Verified ${published} new image fallback(s) on ${target.name}.`);
  }
  if (nextIndex < imageFallbackPublicationFiles.length) {
    console.log(`Image maintenance budget reached on ${target.name}; ${imageFallbackPublicationFiles.length - nextIndex} image(s) deferred to future scans.`);
  }
  if (strict && failures.length) {
    throw new Error(
      `${failures.length} of ${imageFallbackPublicationFiles.length} image fallbacks failed on ${target.name}.`,
    );
  }
  return { published, failed: failures.length };
}

async function verifyPublishedImageFallback(file, target) {
  const url = publicDataUrl(target, `image-fallbacks/${file.fileName}`);
  const response = await fetch(cacheBustUrl(url), {
    headers: { Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok || !String(response.headers.get("content-type") || "").startsWith("image/")) {
    throw new Error(`${url} verification returned HTTP ${response.status}.`);
  }
  const bytes = (await response.arrayBuffer()).byteLength;
  if (bytes < 100) throw new Error(`${url} verification returned an empty image.`);
}

async function verifyImageProxyFallback(file, target) {
  const url = new URL(imageProxyUrlForTarget(target));
  url.searchParams.set("resource", "image");
  url.searchParams.set("id", file.id);
  url.searchParams.set("size", "96");
  if (file.version) url.searchParams.set("v", file.version);
  url.searchParams.set("check", String(Date.now()));
  const response = await fetch(url, {
    headers: { Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" },
    signal: AbortSignal.timeout(60000),
  });
  const source = String(response.headers.get("x-posokanei-image-source") || "");
  if (
    !response.ok
    || !String(response.headers.get("content-type") || "").startsWith("image/")
    || !["local-fallback", "local-image-cache"].includes(source)
  ) {
    throw new Error(`${url} proxy verification returned HTTP ${response.status} from ${source || "unknown"}.`);
  }
  const bytes = (await response.arrayBuffer()).byteLength;
  if (bytes < 100) throw new Error(`${url} proxy verification returned an empty image.`);
}

async function publishDataFile(filePath, remoteName, target, password, uploadOptions = {}) {
  const remoteRoot = target.remoteDir === "." ? "" : `${target.remoteDir}/`;
  try {
    await uploadFileAtomic({
      filePath,
      url: `ftp://${target.host}/${remoteRoot}data/${remoteName}`,
      user: target.user,
      password,
      cwd: projectRoot,
      ...uploadOptions,
    });
  } catch (error) {
    error.refreshStage = "publication";
    throw error;
  }
}

async function fetchPublicJson(url) {
  const response = await fetch(cacheBustUrl(url), {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    throw new Error(`${url} verification returned HTTP ${response.status}.`);
  }
  return response.json();
}

async function fetchPublicText(url) {
  const response = await fetch(cacheBustUrl(url), {
    headers: { Accept: "text/csv" },
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    throw new Error(`${url} verification returned HTTP ${response.status}.`);
  }
  return response.text();
}

function cacheBustUrl(value) {
  const url = new URL(value);
  url.searchParams.set("v", String(Date.now()));
  return url.toString();
}

function sleep(milliseconds) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
}

async function verifyPublicRefreshFiles(expectedGeneratedAt, target) {
  const targetCatalogUrl = target.publicCatalogUrl || publicDataUrl(target, "catalog.json");
  const targetMetaUrl = targetCatalogUrl.replace(/catalog\.json$/, "catalog-meta.json");
  const targetRuntimeUrl = targetCatalogUrl.replace(/catalog\.json$/, "catalog-runtime.json");
  const targetBootstrapUrl = targetCatalogUrl.replace(/catalog\.json$/, "catalog-bootstrap.json");
  const targetPriceChangesUrl = targetCatalogUrl.replace(/catalog\.json$/, "price-changes.csv");
  const targetPriceChangesJsonUrl = targetCatalogUrl.replace(/catalog\.json$/, "price-changes.json");
  const targetPriceChangesPreviewUrl = targetCatalogUrl.replace(
    /catalog\.json$/,
    "price-changes-preview.json",
  );
  const targetPriceChangesApiUrl = targetCatalogUrl.replace(
    /\/data\/catalog\.json$/,
    "/api/price-changes.php",
  );
  const targetStatusUrl = targetCatalogUrl.replace(/catalog\.json$/, "refresh-status.json");
  const targetHealthUrl = targetCatalogUrl.replace(/catalog\.json$/, "catalog-health.json");
  const targetBargainUrl = targetCatalogUrl.replace(/catalog\.json$/, "daily-bargain.json");
  const targetProductDetailsUrl = targetCatalogUrl.replace(
    /\/data\/catalog\.json$/,
    `/api/posokanei.php?resource=products-by-ids&details=1&ids=${encodeURIComponent(detailVerificationProductId)}`,
  );
  let observed = null;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const [
        publicSnapshot,
        publicMeta,
        publicRuntime,
        publicBootstrap,
        publicPriceChanges,
        publicPriceChangesJson,
        publicPriceChangesPreview,
        publicPriceChangesApi,
        publicProductDetails,
        publicCatalogHealth,
        publicRefreshStatus,
      ] = await Promise.all([
        fetchPublicJson(targetCatalogUrl),
        fetchPublicJson(targetMetaUrl),
        fetchPublicJson(targetRuntimeUrl),
        fetchPublicJson(targetBootstrapUrl),
        fetchPublicText(targetPriceChangesUrl),
        fetchPublicJson(targetPriceChangesJsonUrl),
        fetchPublicJson(targetPriceChangesPreviewUrl),
        fetchPublicJson(targetPriceChangesApiUrl),
        fetchPublicJson(targetProductDetailsUrl),
        fetchPublicJson(targetHealthUrl),
        fetchPublicJson(targetStatusUrl),
      ]);
      const priceChanges = inspectPriceChangesCsv(publicPriceChanges);
      const priceChangesJson = inspectPriceChangesJson(publicPriceChangesJson);
      const priceChangesPreview = inspectPriceChangesJson(publicPriceChangesPreview);
      const priceChangesApi = inspectPriceChangesJson(publicPriceChangesApi);
      const detailProduct = Array.isArray(publicProductDetails?.products)
        ? publicProductDetails.products[0]
        : null;
      const activePriceChanges = Number(
        publicMeta?.price_change_stats?.active_offers
          ?? publicSnapshot?.price_change_stats?.active_offers
          ?? 0,
      );
      observed = {
        snapshot: publicSnapshot.generated_at || "",
        metadata: publicMeta.generated_at || "",
        runtime: publicRuntime.generated_at || "",
        bootstrap: publicBootstrap.generated_at || "",
        priceChanges: priceChanges.generatedAt || "",
        priceChangeRows: priceChanges.rowCount,
        priceChangesJson: priceChangesJson.generatedAt || "",
        priceChangeJsonRows: priceChangesJson.rowCount,
        priceChangesPreview: priceChangesPreview.generatedAt || "",
        priceChangePreviewRows: priceChangesPreview.rowCount,
        priceChangesApi: priceChangesApi.generatedAt || "",
        priceChangeApiRows: priceChangesApi.rowCount,
        detailProductId: String(detailProduct?.id || ""),
        detailGeneratedAt: String(publicProductDetails?.snapshot_generated_at || ""),
        health: String(publicCatalogHealth?.generated_at || ""),
        healthProducts: Number(publicCatalogHealth?.current?.product_count || 0),
        activePriceChanges,
        status: publicRefreshStatus.published_at || publicRefreshStatus.generated_at || "",
        partialReceiptMatches: isPublishedPartialReceipt(publicRefreshStatus, publicSnapshot) &&
          isPublishedPartialReceipt(publicRefreshStatus, publicMeta),
        statusValue: publicRefreshStatus.status || "",
        collectionMethodMatches: Boolean(publicSnapshot.partial_refresh) || [publicMeta, publicCatalogHealth, publicRefreshStatus]
          .every(file => file.collection_method === publicSnapshot.collection_method && file.fallback_reason === publicSnapshot.fallback_reason),
      };
      const timestamps = [
        observed.snapshot,
        observed.metadata,
        observed.runtime,
        observed.bootstrap,
        observed.health,
        observed.status,
      ];
      const publishedAt = Date.parse(observed.snapshot);
      const expectedAt = Date.parse(expectedGeneratedAt);
      if (
        timestamps.every((value) => value === observed.snapshot) &&
        observed.collectionMethodMatches &&
        (publicSnapshot.partial_refresh ? observed.partialReceiptMatches : observed.statusValue === "ok") &&
        Number.isFinite(publishedAt) &&
        publishedAt >= expectedAt &&
        priceChanges.rowCount === activePriceChanges &&
        priceChangesJson.rowCount === activePriceChanges &&
        (priceChanges.rowCount === 0 || priceChanges.generatedAt === observed.snapshot) &&
        priceChangesJson.generatedAt === observed.snapshot &&
        observed.priceChangesPreview === observed.snapshot &&
        observed.priceChangePreviewRows === Math.min(
          PRICE_CHANGES_PREVIEW_LIMIT,
          activePriceChanges,
        ) &&
        priceChangesApi.rowCount === activePriceChanges &&
        priceChangesApi.generatedAt === observed.snapshot &&
        observed.detailProductId === detailVerificationProductId &&
        observed.detailGeneratedAt === observed.snapshot &&
        observed.healthProducts === Number(publicSnapshot?.products?.length || 0)
      ) {
        if (observed.snapshot !== expectedGeneratedAt) {
          console.log(`Accepted newer concurrent catalogue ${observed.snapshot}.`);
        }
        break;
      }
    } catch (error) {
      observed = { error: error.message };
    }

    if (attempt === 5) {
      throw new Error(
        `Public catalogue verification did not converge for ${expectedGeneratedAt}: ${JSON.stringify(observed)}.`,
      );
    }
    await sleep(5000);
  }

  console.log(`Verified public catalogue at ${targetCatalogUrl}`);
  console.log(`Verified public metadata at ${targetMetaUrl}`);
  console.log(`Verified compact runtime catalogue at ${targetRuntimeUrl}`);
  console.log(`Verified static startup catalogue at ${targetBootstrapUrl}`);
  console.log(`Verified price-change CSV at ${targetPriceChangesUrl}`);
  console.log(`Verified price-change display data at ${targetPriceChangesJsonUrl}`);
  console.log(`Verified initial price-change preview at ${targetPriceChangesPreviewUrl}`);
  console.log(`Verified compressed price-change API at ${targetPriceChangesApiUrl}`);
  console.log(`Verified product-detail sidecar through ${targetProductDetailsUrl}`);
  console.log(`Verified catalogue health at ${targetHealthUrl}`);
  console.log(`Verified public refresh status at ${targetStatusUrl}`);
  if (existsSync(dailyBargainPath)) {
    const localDailyBargain = JSON.parse(await readFile(dailyBargainPath, "utf8"));
    const publicDailyBargain = await fetchPublicJson(targetBargainUrl);
    if (publicDailyBargain.generated_at !== localDailyBargain.generated_at) {
      throw new Error("Public daily-bargain verification mismatch.");
    }
    console.log(`Verified public daily bargain at ${targetBargainUrl}`);
  }
}

async function verifyCompressedDataDelivery(target, expectedGeneratedAt) {
  const targetCatalogUrl = target.publicCatalogUrl || publicDataUrl(target, "catalog.json");
  const targetRuntimeUrl = targetCatalogUrl.replace(/catalog\.json$/u, "catalog-runtime.json");
  const targetBootstrapUrl = targetCatalogUrl.replace(/catalog\.json$/u, "catalog-bootstrap.json");
  const targetPriceChangesPreviewUrl = targetCatalogUrl.replace(
    /catalog\.json$/u,
    "price-changes-preview.json",
  );
  const targetHealthUrl = targetCatalogUrl.replace(/catalog\.json$/u, "catalog-health.json");

  for (const encoding of ["br", "gzip"]) {
    for (const url of [
      targetRuntimeUrl,
      targetBootstrapUrl,
      targetPriceChangesPreviewUrl,
      targetHealthUrl,
    ]) {
      const response = await fetch(cacheBustUrl(url), {
        method: "HEAD",
        headers: { "Accept-Encoding": encoding },
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok || response.headers.get("content-encoding") !== encoding) {
        throw new Error(`${url} did not negotiate ${encoding} compression.`);
      }
    }
  }

  const bootstrapResponse = await fetch(cacheBustUrl(targetBootstrapUrl), {
    headers: { Accept: "application/json", "Accept-Encoding": "br" },
    signal: AbortSignal.timeout(60000),
  });
  const bootstrap = await bootstrapResponse.json();
  if (bootstrap.generated_at !== expectedGeneratedAt) {
    throw new Error("Compressed bootstrap verification returned a different catalogue.");
  }
  console.log(`Verified Brotli and gzip catalogue delivery at ${targetRuntimeUrl}`);
}

function buildFtpTargets() {
  const primary = {
    name: "primary",
    required: true,
    host: requiredEnv("FTP_HOST"),
    remoteDir: trimSlashes(requiredEnv("FTP_REMOTE_DIR")) || ".",
    user: requiredEnv("FTP_USER"),
    password: process.env.FTP_PASS || "",
    keychainService: process.env.FTP_KEYCHAIN_SERVICE || "",
    publicCatalogUrl: process.env.POSOKANEI_PUBLIC_CATALOG_URL || "",
  };
  if (!process.env.FTP_MIRROR_HOST) return [primary];
  return [
    primary,
    {
      name: "legacy",
      required: false,
      host: requiredEnv("FTP_MIRROR_HOST"),
      remoteDir: trimSlashes(requiredEnv("FTP_MIRROR_REMOTE_DIR")) || ".",
      user: requiredEnv("FTP_MIRROR_USER"),
      password: process.env.FTP_MIRROR_PASS || "",
      keychainService: process.env.FTP_MIRROR_KEYCHAIN_SERVICE || "",
      publicCatalogUrl: process.env.POSOKANEI_MIRROR_PUBLIC_CATALOG_URL || "",
    },
  ];
}

function publicDataUrl(target, fileName) {
  if (target.publicCatalogUrl) {
    return target.publicCatalogUrl.replace(/catalog\.json$/, fileName);
  }
  const remoteRoot = target.remoteDir === "." ? "" : `${target.remoteDir}/`;
  return `https://${target.host}/${remoteRoot}data/${fileName}`;
}

function imageProxyUrlsForTargets() {
  return ftpTargets.map(imageProxyUrlForTarget);
}

function imageProxyUrlForTarget(target) {
  const catalogUrl = target.publicCatalogUrl || publicDataUrl(target, "catalog.json");
  return catalogUrl.replace(/\/data\/catalog\.json$/u, "/api/posokanei.php");
}

async function readImageFallbackState() {
  try {
    const state = JSON.parse(await readFile(imageFallbackStatePath, "utf8"));
    return {
      catalogCursor: Math.max(
        0,
        Number(state?.catalog_cursor ?? state?.cursor) || 0,
      ),
      recentCursor: Math.max(0, Number(state?.recent_changes_cursor) || 0),
    };
  } catch {
    return { catalogCursor: 0, recentCursor: 0 };
  }
}

async function writeImageFallbackState({ catalogCursor, recentCursor }) {
  await mkdir(dirname(imageFallbackStatePath), { recursive: true });
  await writeFile(
    imageFallbackStatePath,
    `${JSON.stringify({
      catalog_cursor: Math.max(0, Number(catalogCursor) || 0),
      recent_changes_cursor: Math.max(0, Number(recentCursor) || 0),
      updated_at: new Date().toISOString(),
    }, null, 2)}\n`,
    "utf8",
  );
}

function optionalRemoteImageEnvironment() {
  const configuredForcedIds = String(process.env.POSOKANEI_IMAGE_FORCE_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const forcedIds = collectReportedImageIds([], [
    ...configuredForcedIds,
    ...reportedImageIds,
  ]);
  return [
    ["POSOKANEI_IMAGE_FORCE_IDS", forcedIds.join(",")],
    [
      "POSOKANEI_IMAGE_FALLBACK_ROTATION_LIMIT",
      process.env.POSOKANEI_IMAGE_FALLBACK_ROTATION_LIMIT,
    ],
    [
      "POSOKANEI_IMAGE_RECENT_ROTATION_LIMIT",
      process.env.POSOKANEI_IMAGE_RECENT_ROTATION_LIMIT,
    ],
    [
      "POSOKANEI_IMAGE_FALLBACK_CONCURRENCY",
      process.env.POSOKANEI_IMAGE_FALLBACK_CONCURRENCY,
    ],
    [
      "POSOKANEI_IMAGE_PROXY_CHECK_SIZES",
      process.env.POSOKANEI_IMAGE_PROXY_CHECK_SIZES,
    ],
  ]
    .filter(([, value]) => String(value || "").trim() !== "")
    .map(([name, value]) => `${name}=${shellQuote(String(value))}`);
}

async function fetchReportedImageIds() {
  const payloads = [];
  for (const target of ftpTargets) {
    const url = new URL(imageProxyUrlForTarget(target));
    url.searchParams.set("resource", "image-missing-reports");
    try {
      payloads.push(await fetchPublicJson(url.toString()));
    } catch (error) {
      console.error(
        `Missing-image reports were unavailable on ${target.name}: ${describeRefreshError(error)}`,
      );
    }
  }
  const ids = collectReportedImageIds(payloads);
  if (ids.length) {
    console.log(`Prioritizing ${ids.length} browser-observed missing image(s).`);
  }
  return ids;
}

function normalizeImageFallbackFiles(files, outputDirectory) {
  if (!Array.isArray(files)) return [];
  return files.map((file) => {
    const fileName = String(file?.fileName || "");
    if (
      basename(fileName) !== fileName
      || !/^[a-zA-Z0-9_.-]+\.(?:avif|gif|jpg|png|webp)$/u.test(fileName)
    ) {
      throw new Error("Image fallback summary contains an unsafe file name.");
    }
    return {
      id: String(file?.id || ""),
      version: String(file?.version || ""),
      fileName,
      filePath: resolve(outputDirectory, fileName),
    };
  });
}

async function optimizeLargeImageFallbacks(files) {
  const publishable = [];
  for (const file of files) {
    const sourceStat = await stat(file.filePath);
    if (sourceStat.size <= maximumPublishedImageFallbackBytes) {
      publishable.push(file);
      continue;
    }

    let optimized = false;
    const extension = file.fileName.split(".").at(-1) || "img";
    for (const maximumDimension of [1600, 1280, 960]) {
      const temporaryPath = `${file.filePath}.resized-${process.pid}-${maximumDimension}.${extension}`;
      try {
        await run("sips", [
          "--resampleHeightWidthMax",
          String(maximumDimension),
          file.filePath,
          "--out",
          temporaryPath,
        ], { quiet: true });
        const resizedStat = await stat(temporaryPath);
        if (
          resizedStat.size > 100
          && resizedStat.size <= maximumPublishedImageFallbackBytes
        ) {
          await rename(temporaryPath, file.filePath);
          console.log(
            `Optimized oversized image fallback ${file.id} from ${sourceStat.size} `
            + `to ${resizedStat.size} bytes.`,
          );
          optimized = true;
          break;
        }
      } catch (error) {
        console.error(
          `Could not resize image fallback ${file.id} at ${maximumDimension}px: `
          + describeRefreshError(error),
        );
      } finally {
        await rm(temporaryPath, { force: true });
      }
    }

    if (optimized) publishable.push(file);
    else {
      console.error(
        `Image fallback ${file.id} remains above the publication size limit and was skipped.`,
      );
    }
  }
  return publishable;
}

function run(command, args, options = {}) {
  return runRefreshCommand(command, args, { cwd: projectRoot, ...options });
}

function trimSlashes(value) {
  return String(value).replace(/^\/+|\/+$/g, "");
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
