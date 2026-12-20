import closePageAndBrowser from "@/api/scraper/browser/closePageAndBrowser";
import isBlocked from "@/api/scraper/browser/isBlocked";
import sendPostRequest from "@/api/scraper/browser/sendPostRequest";
import takeScreenshot from "@/api/scraper/browser/takeScreenshot";
import handleValidationError from "@/api/scraper/utils/handleValidationError";
import ErrorResponse from "@/common/utils/ErrorResponse";
import { handleFailureResponse, handleSuccessResponse } from "@/common/utils/httpHandlers";
import { logger } from "@/server";
import type { Request, Response } from "express";
import type pino from "pino";
import { connect, type PageWithCursor } from "puppeteer-real-browser";
type ConnectedBrowser = Awaited<ReturnType<typeof connect>>["browser"];
import { z } from "zod";

const ProxySchema = z.object({
    host: z.string(),
    port: z.number(),
    username: z.string(),
    password: z.string(),
});

const PostRequestDataSchema = z.record(z.unknown());

const DEFAULT_TIMEOUT_MS = 60_000;

export const ScrapeClearanceRequestSchema = z.object({
    url: z.string(),
    timeout: z.number().positive().optional().default(DEFAULT_TIMEOUT_MS),
    proxy: ProxySchema.optional(),
    method: z.enum(["GET", "POST"]).optional().default("GET"),
    data: PostRequestDataSchema.optional(),
});

export type ScrapeClearanceData = z.infer<typeof ScrapeClearanceRequestSchema>;

interface TypedRequest extends Request {
    body: z.infer<typeof ScrapeClearanceRequestSchema>;
}

export async function scrapeClearance(req: TypedRequest, res: Response) {
    const browserLogger = logger.child({ endpoint: "scrapeClearance" });
    let browser: ConnectedBrowser | undefined;
    let page: PageWithCursor | undefined;
    let cleanupPromise: Promise<void> | null = null;

    const abortController = new AbortController();
    const { signal } = abortController;

    const cleanupBrowser = () => {
        if (!cleanupPromise) {
            cleanupPromise = closePageAndBrowser(page, browser, browserLogger);
        }
        return cleanupPromise;
    };

    const onClientClose = () => {
        if (!res.writableEnded && !signal.aborted) {
            browserLogger.info("Client disconnected, aborting scrape");
            abortController.abort();
            if (page || browser) {
                void cleanupBrowser();
            }
        }
    };

    res.on("close", onClientClose);

    try {
        const data = ScrapeClearanceRequestSchema.parse(req.body);

        if (res.closed && !res.writableEnded) {
            browserLogger.info("Client already disconnected before starting browser");
            abortController.abort();
            return;
        }

        browserLogger.info("Starting browser");

        const connectOptions: any = {
            headless: false,
            args: [],
            customConfig: {},
            turnstile: true,
            connectOption: {},
            disableXvfb: false,
            ignoreAllFlags: false,
        };

        if (data.proxy) {
            connectOptions.proxy = { ...data.proxy };
        }

        const connection = await connect(connectOptions);

        const connectedBrowser = connection.browser;
        const connectedPage = connection.page;
        browser = connectedBrowser;
        page = connectedPage;

        if (signal.aborted) {
            return;
        }

        connectedPage.setDefaultTimeout(data.timeout);
        connectedPage.setDefaultNavigationTimeout(data.timeout);

        let initialResponse = null;
        if (data.method === "GET") {
            initialResponse = await connectedPage.goto(data.url, { waitUntil: "networkidle2" });
        } else if (data.method === "POST") {
            await sendPostRequest(connectedPage, data);
        }

        if (signal.aborted) {
            return;
        }

        browserLogger.info(`Navigated to ${data.url} using ${data.method} method`);

        if (await isBlocked(connectedPage)) {
            if (signal.aborted) {
                return;
            }
            browserLogger.info(
                "You were blocked by Cloudflare, this is likely because your IP address is blacklisted or your proxy is unreliable"
            );
            return handleFailureResponse(
                ErrorResponse.create("error", "Blocked by Cloudflare"),
                res
            );
        }

        if (signal.aborted) {
            return;
        }

        let session;
        const pageTitle = await connectedPage.title().catch(() => "");
        if (
            initialResponse &&
            [200, 302].includes(initialResponse.status()) &&
            !pageTitle.includes("Just a moment")
        ) {
            browserLogger.info("No Cloudflare challenge detected on initial navigation");
            const cookies = await connectedBrowser.cookies();
            const headers = sanitizeRequestHeaders(initialResponse.request().headers());
            session = { cookies, headers };
        } else {
            session = await getClearance(
                connectedPage,
                connectedBrowser,
                data,
                browserLogger,
                signal,
                initialResponse ? sanitizeRequestHeaders(initialResponse.request().headers()) : {}
            );
        }

        if (signal.aborted) {
            return;
        }

        browserLogger.info("Successfully obtained clearance");

        return handleSuccessResponse(session, res);
    } catch (error) {
        if (signal.aborted || res.writableEnded || res.headersSent) {
            browserLogger.info(
                { msg: error instanceof Error ? error.message : String(error) },
                "Scrape aborted or response already closed"
            );
            return;
        }

        const errorData: Record<string, unknown> = {};

        if (error instanceof Error) {
            errorData.msg = error.message;
            if (error.stack) errorData.stack = error.stack;
        } else {
            errorData.msg = String(error);
        }
        browserLogger.error(errorData);

        if (error instanceof z.ZodError) {
            return handleValidationError(error, res);
        }

        if (page && !page.isClosed()) {
            await takeScreenshot("obtaining-clearance", page);
        }

        const errorMessage: string = error instanceof Error ? error.message : "Unknown error";
        return handleFailureResponse(ErrorResponse.create("error", errorMessage), res);
    } finally {
        res.off("close", onClientClose);
        await cleanupBrowser();
    }
}

function sanitizeRequestHeaders(headers: Record<string, string>) {
    const sanitized = { ...headers };
    delete sanitized["content-type"];
    delete sanitized["accept-encoding"];
    delete sanitized["accept"];
    delete sanitized["content-length"];
    return sanitized;
}

async function getClearance(
    page: PageWithCursor,
    browser: ConnectedBrowser,
    data: ScrapeClearanceData,
    logger: pino.Logger,
    signal: AbortSignal,
    initialHeaders: Record<string, string>
) {
    if (signal.aborted) {
        throw new Error("Client disconnected");
    }

    logger.info("Waiting for Cloudflare challenge to complete");

    let isResolved = false;

    return new Promise((resolve, reject) => {
        let cl: ReturnType<typeof setTimeout>;
        let poll: ReturnType<typeof setInterval>;
        let lastHeaders: Record<string, string> = initialHeaders;

        const target = new URL(data.url);

        const isTargetResponse = (url: string) => {
            try {
                const responseUrl = new URL(url);
                return (
                    responseUrl.origin === target.origin &&
                    responseUrl.pathname === target.pathname
                );
            } catch {
                return false;
            }
        };

        const hasClearanceCookie = async () => {
            const cookies = await browser.cookies();
            return cookies.some((cookie) => cookie.name === "cf_clearance");
        };

        const cleanup = () => {
            clearTimeout(cl);
            clearInterval(poll);
            signal.removeEventListener("abort", onAbort);
        };

        const finishIfCleared = async () => {
            if (isResolved || !(await hasClearanceCookie())) return;
            if (isResolved) return;

            isResolved = true;
            cleanup();
            resolve({
                cookies: await browser.cookies(),
                headers: lastHeaders,
            });
        };

        const onAbort = () => {
            if (!isResolved) {
                isResolved = true;
                cleanup();
                reject(new Error("Client disconnected"));
            }
        };

        signal.addEventListener("abort", onAbort, { once: true });

        cl = setTimeout(() => {
            if (!isResolved) {
                isResolved = true;
                cleanup();
                reject("Timeout Error");
            }
        }, data.timeout);

        poll = setInterval(() => {
            void finishIfCleared().catch(() => {});
        }, 250);

        page.setRequestInterception(true)
            .then(() => {
                if (isResolved) return;
                page.on("request", async (request) => request.continue());
                page.on("response", async (res) => {
                    try {
                        if (
                            !isResolved &&
                            [200, 302].includes(res.status()) &&
                            isTargetResponse(res.url())
                        ) {
                            lastHeaders = sanitizeRequestHeaders(res.request().headers());
                            await finishIfCleared();
                        }
                    } catch (e) {}
                });
            })
            .catch((err) => {
                if (!isResolved) {
                    isResolved = true;
                    cleanup();
                    reject(err);
                }
            });
    });
}
