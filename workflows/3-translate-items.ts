import { fs } from "../deps.ts";
import { FormatedItem, ItemsJson, RunOptions } from "../interface.ts";
import {
  getCurrentItemsFilePath,
  getDataFormatedPath,
  getDataTranslatedPath,
  getFilesByTargetSiteIdentifiers,
  getTargetSiteIdentifiersByFilePath,
  hasSameKeys,
  readJSONFile,
  writeJSONFile,
} from "../util.ts";
import log from "../log.ts";
import SourceItemAdapter from "../adapters/source.ts";
import DPro, { TranslateError } from "../dp.ts";
import { sanitizeErrorForReport } from "../health.ts";

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min = 1,
  max = 1000,
): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(max, parsed);
}

export default async function translateItems(options: RunOptions) {
  const config = options.config;
  await fs.ensureDir(getDataFormatedPath());
  await fs.ensureDir(getDataTranslatedPath());

  const sites = (options.siteIdentifiers || []).filter(
    (siteIdentifier) => !config.sites[siteIdentifier]?.stop,
  );
  const { files: allFiles, targetSiteIdentifiers } =
    await getFilesByTargetSiteIdentifiers(getDataFormatedPath(), sites);

  // Skip orphaned formatted files whose target sites are all stopped so we don't
  // spend LLM tokens or report phantom backlog for retired sites.
  const files = allFiles.filter((file) => {
    const fileSites = getTargetSiteIdentifiersByFilePath(file);
    return fileSites.some((siteId) => !config.sites[siteId]?.stop);
  });

  if (files.length === 0) {
    if (options.health) {
      options.health.translate = {
        totalFiles: 0,
        apiTranslated: 0,
        cacheHit: 0,
        failed: 0,
        permanentFallback: 0,
        remainingFormated: 0,
      };
    }
    return;
  }

  const currentTranslationsMap = new Map<
    string,
    Record<string, Record<string, string>>
  >();

  // Load current translated files into cache map
  for await (const entry of fs.walk(getDataTranslatedPath())) {
    if (entry.isFile && entry.name.endsWith(".json")) {
      const translationJson = (await readJSONFile(
        entry.path,
      )) as FormatedItem;

      if (translationJson._translations && translationJson.id) {
        const itemInstance = new SourceItemAdapter(translationJson);
        const cachedKeys = itemInstance.getCachedKeys();

        for (const cachedKey of cachedKeys) {
          currentTranslationsMap.set(
            cachedKey,
            translationJson._translations,
          );
        }
      }
    }
  }
  const translationFolderCachedSize = currentTranslationsMap.size;
  log.info(`found ${translationFolderCachedSize} cached translation files`);

  // Load current ItemsJson into cache map
  for (const siteIdentifier of targetSiteIdentifiers) {
    const currentItemsPath = getCurrentItemsFilePath(siteIdentifier);
    const siteConfig = config.sites[siteIdentifier];
    if (!siteConfig || siteConfig.stop) {
      continue;
    }

    let currentItemsJson: ItemsJson = {
      items: {},
    };
    try {
      currentItemsJson = await readJSONFile(currentItemsPath);
    } catch (e) {
      log.debug(
        `read current items file failed, ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
    const itemsKeys = Object.keys(currentItemsJson.items);
    for (const key of itemsKeys) {
      const currentItem = currentItemsJson.items[key];
      if (currentItem._translations) {
        const itemInstance = new SourceItemAdapter(currentItem);
        const cachedKeys = itemInstance.getCachedKeys();

        for (const cachedKey of cachedKeys) {
          currentTranslationsMap.set(cachedKey, currentItem._translations);
        }
      }
    }
  }

  log.info(
    `found ${currentTranslationsMap.size} current  items translated Cache`,
  );

  const translation = new DPro();

  let totalProcessed = 0;
  let completedFiles = 0;
  let translateWithAPITotal = 0;
  let failedTotal = 0;
  let permanentFallbackTotal = 0;
  let consecutiveFailures = 0;
  let translateWithCacheTotal = 0;

  // Failing this many times in a row means the translate API itself is down
  // (exhausted quota, blocked egress IP, upstream outage) rather than one bad
  // item — that, and only that, is worth aborting the whole run for.
  const maxConsecutiveFailures = parsePositiveInt(
    Deno.env.get("TRANSLATE_MAX_CONSECUTIVE_FAILURES"),
    10,
    1,
    100,
  );
  const concurrency = parsePositiveInt(
    Deno.env.get("TRANSLATE_CONCURRENCY"),
    5,
    1,
    10,
  );
  const rawLimit = (Deno.env.get("TRANSLATE_COUNT") ?? "").trim();
  const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : -1;
  const translateCountLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? parsedLimit
    : -1;
  const rawTimeout = (Deno.env.get("TRANSLATE_TIMEOUT") ?? "").trim();
  const parsedTimeout = rawTimeout ? Number.parseInt(rawTimeout, 10) : 120;
  const translateTimeout = Number.isFinite(parsedTimeout) ? parsedTimeout : 120;

  log.info(
    `start translate ${files.length} items (concurrency=${concurrency}, maxConsecutiveFailures=${maxConsecutiveFailures})`,
  );

  const startTime = Date.now();
  const poolAbortController = new AbortController();
  let abortError: Error | null = null;
  let stopReason: "timeout" | "limit" | null = null;
  let nextIndex = 0;
  let claimedCount = 0;

  const isNoTranslate = Deno.env.get("NO_TRANSLATE") === "1";

  const claimNextFile = (): { file: string; seq: number } | null => {
    if (abortError || stopReason) return null;
    if (nextIndex >= files.length) return null;

    if (translateTimeout > 0) {
      const elapsedMinutes = (Date.now() - startTime) / 1000 / 60;
      if (elapsedMinutes > translateTimeout) {
        stopReason = "timeout";
        log.info(
          `translate timeout, elapsed time: ${elapsedMinutes.toFixed(1)} minutes, expect time: ${translateTimeout} minutes`,
        );
        return null;
      }
    }

    if (translateCountLimit > 0 && claimedCount >= translateCountLimit) {
      stopReason = "limit";
      log.info(
        `reached translate count limit ${translateCountLimit}, stopping new claims`,
      );
      return null;
    }

    const file = files[nextIndex++];
    claimedCount++;
    return { file, seq: claimedCount };
  };

  const processFile = async (file: string, seq: number) => {
    totalProcessed += 1;

    const item = (await readJSONFile(file)) as FormatedItem;
    const itemInstance = new SourceItemAdapter(item);
    const originalTranslations = (
      item._translations ? item._translations[item._original_language] : {}
    ) as Record<string, string>;
    const originalTranslationKeys = Object.keys(originalTranslations);

    const fileTargetSites = getTargetSiteIdentifiersByFilePath(file);
    const translatedPath = itemInstance.getTranslatedPath(fileTargetSites);
    const translations: Record<string, Record<string, string>> = {
      ...item._translations,
    };

    const sameKeys = hasSameKeys(
      currentTranslationsMap,
      itemInstance.getCachedKeys(),
      "and",
    );
    if (sameKeys.length > 0) {
      const cachedTranslations = sameKeys[0];
      if (cachedTranslations) {
        const cachedKeys = Object.keys(cachedTranslations);
        for (const key of cachedKeys) {
          if (!translations[key]) {
            log.debug(
              `use cached translation for ${key}`,
              cachedTranslations[key],
            );
            translations[key] = {
              ...cachedTranslations[key],
              ...translations[key],
            };
          }
        }
      }
    }

    const translatedJson: Record<string, unknown> = {
      ...item,
    };

    let isTranslateSuccess = false;
    if (isNoTranslate || originalTranslationKeys.length === 0) {
      isTranslateSuccess = true;
    } else {
      isTranslateSuccess = true;
      for (const field of originalTranslationKeys) {
        if (abortError) {
          isTranslateSuccess = false;
          break;
        }

        const todoLanguages = [];
        for (const language of config.languages) {
          if (language.code === item._original_language) {
            continue;
          }
          if (
            translations[language.code] &&
            translations[language.code][field] !== undefined
          ) {
            continue;
          }
          todoLanguages.push(language);
        }

        if (todoLanguages.length === 0) {
          log.info(
            `${seq}/${files.length} ${file} use cached translation, skip`,
          );
          translateWithCacheTotal++;
          continue;
        }

        const value = originalTranslations[field];
        log.info(`translating ${file} ${field}: ${value} `);
        try {
          const translated = await translation.translate(
            value,
            item._original_language,
            todoLanguages.map((lang) => lang.code),
            poolAbortController.signal,
          );

          for (const languageCode of Object.keys(translated)) {
            if (!translations[languageCode]) {
              translations[languageCode] = {};
            }
            translations[languageCode][field] = translated[languageCode];
          }
          translateWithAPITotal += 1;
          consecutiveFailures = 0;

          log.info(`${seq}/${files.length} translated result:`, translated);
          if (translateWithAPITotal % 10 === 0) {
            log.info(`translated ${translateWithAPITotal} items `);
          }
        } catch (e) {
          // If another worker already triggered a pool abort, exit quietly without
          // mutating failure counts or deleting the formatted file.
          if (poolAbortController.signal.aborted && abortError) {
            isTranslateSuccess = false;
            break;
          }

          failedTotal++;
          consecutiveFailures++;
          log.warn(`${seq}/${files.length} translate ${file} ${value} failed`);
          log.warn(e);

          if (e instanceof TranslateError && e.fatal) {
            abortError = new Error(
              `translate fatal error (${e.status}), aborting immediately`,
              { cause: e },
            );
            poolAbortController.abort(abortError);
            isTranslateSuccess = false;
            break;
          }

          // Checked before permanent fallback so an API-wide outage that
          // looks permanent still aborts instead of shipping untranslated items.
          if (consecutiveFailures >= maxConsecutiveFailures) {
            abortError = new Error(
              `translate failed ${consecutiveFailures} times in a row, aborting`,
              { cause: e },
            );
            poolAbortController.abort(abortError);
            isTranslateSuccess = false;
            break;
          }

          if (e instanceof TranslateError && e.permanent) {
            // This sentence will never translate; keep original text so the item
            // still ships and stops blocking future runs.
            permanentFallbackTotal++;
            log.warn(
              `translate permanently rejected, keeping original text for ${field}`,
            );
            for (const language of todoLanguages) {
              if (!translations[language.code]) {
                translations[language.code] = {};
              }
              translations[language.code][field] = value;
            }
          } else {
            // Transient: leave the formatted file in place for the next run.
            isTranslateSuccess = false;
            break;
          }
        }
      }
    }

    if (isTranslateSuccess) {
      if (translations && Object.keys(translations).length > 0) {
        const languages = Object.keys(translations);
        for (const language of languages) {
          const langTranslations = translations[language];
          if (langTranslations && Object.keys(langTranslations).length > 0) {
            const keys = Object.keys(langTranslations);
            for (const key of keys) {
              if (key === "title" && typeof langTranslations[key] === "string") {
                let sanitized = sanitizeTitle(langTranslations[key]);
                // A title made only of emoji (e.g. "📸") sanitizes to empty;
                // keep the emoji instead of losing the title.
                if (!sanitized.title) {
                  sanitized = sanitizeTitle(langTranslations[key], {
                    keepEmoji: true,
                  });
                }
                langTranslations[key] = sanitized.title;
              }
            }
          }
        }
      }

      translatedJson._translations = translations;
      await writeJSONFile(translatedPath, translatedJson);
      await Deno.remove(file);
      completedFiles += 1;
    }
  };

  try {
    const workerCount = Math.min(concurrency, files.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const next = claimNextFile();
        if (!next) break;
        await processFile(next.file, next.seq);
      }
    });
    await Promise.all(workers);
  } finally {
    const remainingFormated = Math.max(0, files.length - completedFiles);
    if (options.health) {
      options.health.translate = {
        totalFiles: files.length,
        apiTranslated: translateWithAPITotal,
        cacheHit: translateWithCacheTotal,
        failed: failedTotal,
        permanentFallback: permanentFallbackTotal,
        remainingFormated,
        ...(abortError
          ? { abortError: sanitizeErrorForReport(abortError) }
          : {}),
      };
    }
    log.info(
      `translated ${totalProcessed} items (completed=${completedFiles}, remaining=${remainingFormated}), failed ${failedTotal} items, use api: ${translateWithAPITotal}, use cache: ${translateWithCacheTotal}`,
    );
  }

  if (abortError) {
    throw abortError;
  }
}

/**
 * 标题处理函数的配置选项接口
 */
interface SanitizeOptions {
  /** 最大标题长度 */
  maxLength?: number;
  /** 是否保留 emoji */
  keepEmoji?: boolean;
  /** 自定义替换规则 */
  customReplacements?: Array<[string | RegExp, string]>;
}

/**
 * 处理结果接口
 */
interface SanitizeResult {
  /** 处理后的标题 */
  title: string;
  /** 是否被截断 */
  truncated: boolean;
  /** 原始长度 */
  originalLength: number;
  /** 处理后长度 */
  finalLength: number;
}

/**
 * 安全处理用户提交的标题
 * @param title - 原始标题
 * @param options - 配置选项
 * @returns 处理后的结果对象
 * @throws {Error} 当输入标题不是字符串类型时抛出错误
 */
function sanitizeTitle(
  title: string,
  options: SanitizeOptions = {},
): SanitizeResult {
  if (typeof title !== "string") {
    throw new TypeError("Title must be a string");
  }

  const {
    maxLength = 400,
    keepEmoji = false,
    customReplacements = [],
  } = options;

  const originalLength = title.length;
  let sanitized = title;

  // 去除 HTML 标签
  sanitized = sanitized.replace(/<[^>]*>/g, "");

  // 去除首尾空格
  sanitized = sanitized.trim();

  // 根据 keepEmoji 选项决定是否保留表情符号
  if (!keepEmoji) {
    sanitized = sanitized.replace(
      /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}]/gu,
      "",
    );
  }

  // 过滤特殊字符，只保留基本标点符号和文字（keepEmoji 时也保留 emoji）
  sanitized = sanitized.replace(
    keepEmoji
      ? /[^\p{L}\p{N}\p{P}\p{Z}\p{Extended_Pictographic}\u{200D}\u{FE0F}]/gu
      : /[^\p{L}\p{N}\p{P}\p{Z}]/gu,
    "",
  );

  // 将多个空格替换为单个空格
  sanitized = sanitized.replace(/\s+/g, " ");

  // 应用自定义替换规则
  for (const [pattern, replacement] of customReplacements) {
    sanitized = sanitized.replace(pattern, replacement);
  }

  // 标题只会写进 json 和模板，不进数据库，不要做 SQL 转义：
  // 之前这里把 ' 转成 ''，页面上就显示成 It''s（旧数据在 adapters/source.ts 读取时还原）。
  // null 字节、ctrl+Z 这类控制字符已经被上面的字符过滤去掉了。

  const wasTruncated = sanitized.length > maxLength;

  if (wasTruncated) {
    sanitized = sanitized.substring(0, maxLength);
  }

  return {
    title: sanitized,
    truncated: wasTruncated,
    originalLength,
    finalLength: sanitized.length,
  };
}
