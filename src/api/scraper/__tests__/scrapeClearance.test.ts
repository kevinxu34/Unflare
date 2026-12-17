import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockConnect, mockTakeScreenshot, mockIsBlocked } = vi.hoisted(() => ({
    mockConnect: vi.fn(),
    mockTakeScreenshot: vi.fn(),
    mockIsBlocked: vi.fn(),
}));

vi.mock("puppeteer-real-browser", () => ({
    connect: mockConnect,
}));

vi.mock("@/server", () => ({
    logger: {
        child: () => ({
            info: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            warn: vi.fn(),
        }),
    },
}));

vi.mock("@/api/scraper/browser/takeScreenshot", () => ({
    default: mockTakeScreenshot,
}));

vi.mock("@/api/scraper/browser/isBlocked", () => ({
    default: mockIsBlocked,
}));

import { ScrapeClearanceRequestSchema, scrapeClearance } from "@/api/scraper/scrapeClearance";

interface MockResponse extends EventEmitter {
    writableEnded: boolean;
    headersSent: boolean;
    closed: boolean;
    statusCode: number;
    body: unknown;
    status: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
}

function createMockResponse(): MockResponse {
    const res = new EventEmitter() as MockResponse;
    res.writableEnded = false;
    res.headersSent = false;
    res.closed = false;
    res.statusCode = 200;
    res.body = undefined;

    res.status = vi.fn((code: number) => {
        res.statusCode = code;
        return res;
    });
    res.send = vi.fn((payload: unknown) => {
        res.body = payload;
        res.headersSent = true;
        res.writableEnded = true;
        return res;
    });
    res.json = vi.fn((payload: unknown) => {
        res.body = payload;
        res.headersSent = true;
        res.writableEnded = true;
        return res;
    });

    return res;
}

function createMockPage() {
    const pageEmitter = new EventEmitter();
    return Object.assign(pageEmitter, {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        goto: vi.fn(),
        title: vi.fn().mockResolvedValue("Just a moment..."),
        setRequestInterception: vi.fn().mockResolvedValue(undefined),
        waitForNavigation: vi.fn().mockResolvedValue(undefined),
        isClosed: vi.fn().mockReturnValue(false),
        close: vi.fn().mockResolvedValue(undefined),
    });
}

function createMockBrowser() {
    return {
        connected: true,
        cookies: vi.fn().mockResolvedValue([{ name: "cf_clearance", value: "abc" }]),
        close: vi.fn().mockResolvedValue(undefined),
    };
}

describe("ScrapeClearanceRequestSchema", () => {
    it("rejects timeout 0, negative timeout, and timeout > 300_000, and defaults omitted timeout to 60_000", () => {
        expect(ScrapeClearanceRequestSchema.safeParse({ url: "https://example.com", timeout: 0 }).success).toBe(false);
        expect(ScrapeClearanceRequestSchema.safeParse({ url: "https://example.com", timeout: -100 }).success).toBe(false);
        expect(ScrapeClearanceRequestSchema.safeParse({ url: "https://example.com", timeout: 300_001 }).success).toBe(false);

        const defaulted = ScrapeClearanceRequestSchema.parse({ url: "https://example.com" });
        expect(defaulted.timeout).toBe(60_000);

        const validMax = ScrapeClearanceRequestSchema.safeParse({
            url: "https://example.com",
            timeout: 300_000,
        });
        expect(validMax.success).toBe(true);
    });
});

describe("scrapeClearance", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockIsBlocked.mockResolvedValue(false);
    });

    it("aborts immediately and closes page and browser when client disconnects during getClearance", async () => {
        const page = createMockPage();
        const browser = createMockBrowser();
        page.goto.mockResolvedValue({
            status: () => 403,
            request: () => ({ headers: () => ({ "user-agent": "ua" }) }),
        });

        let resolveInterception!: () => void;
        page.setRequestInterception.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveInterception = resolve;
                })
        );

        mockConnect.mockResolvedValue({ browser, page });

        const req = {
            body: { url: "https://example.com", timeout: 60_000 },
        } as unknown as Request;
        const res = createMockResponse();

        const scrapePromise = scrapeClearance(req as any, res as unknown as Response);

        // Wait until getClearance has been entered
        await vi.waitFor(() => {
            expect(page.setRequestInterception).toHaveBeenCalledTimes(1);
        });

        // Simulate client disconnect mid-request
        res.closed = true;
        res.emit("close");

        await scrapePromise;
        resolveInterception?.();

        expect(page.close).toHaveBeenCalledTimes(1);
        expect(browser.close).toHaveBeenCalledTimes(1);
        expect(mockTakeScreenshot).not.toHaveBeenCalled();
        expect(res.send).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
    });

    it("closes page and browser without calling page.goto when client disconnects while connect() is pending", async () => {
        const page = createMockPage();
        const browser = createMockBrowser();

        let resolveConnect!: (value: { browser: typeof browser; page: typeof page }) => void;
        mockConnect.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveConnect = resolve;
                })
        );

        const req = {
            body: { url: "https://example.com", timeout: 60_000 },
        } as unknown as Request;
        const res = createMockResponse();

        const scrapePromise = scrapeClearance(req as any, res as unknown as Response);

        await vi.waitFor(() => {
            expect(mockConnect).toHaveBeenCalledTimes(1);
        });

        // Client disconnects before connect() finishes
        res.closed = true;
        res.emit("close");

        // Now connect() resolves
        resolveConnect({ browser, page });

        await scrapePromise;

        expect(page.goto).not.toHaveBeenCalled();
        expect(page.close).toHaveBeenCalledTimes(1);
        expect(browser.close).toHaveBeenCalledTimes(1);
        expect(mockTakeScreenshot).not.toHaveBeenCalled();
        expect(res.send).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
    });

    it("completes normally when res.writableEnded is true before close is emitted", async () => {
        const page = createMockPage();
        const browser = createMockBrowser();
        page.title.mockResolvedValue("Example Domain");
        page.goto.mockResolvedValue({
            status: () => 200,
            request: () => ({
                headers: () => ({
                    "user-agent": "ua",
                    accept: "*/*",
                }),
            }),
        });

        mockConnect.mockResolvedValue({ browser, page });

        const req = {
            body: { url: "https://example.com", timeout: 15_000 },
        } as unknown as Request;
        const res = createMockResponse();

        await scrapeClearance(req as any, res as unknown as Response);
        res.emit("close");

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.send).toHaveBeenCalledWith({
            cookies: [{ name: "cf_clearance", value: "abc" }],
            headers: { "user-agent": "ua" },
        });
        expect(page.setDefaultTimeout).toHaveBeenCalledWith(15_000);
        expect(page.setDefaultNavigationTimeout).toHaveBeenCalledWith(15_000);
        expect(page.close).toHaveBeenCalledTimes(1);
        expect(browser.close).toHaveBeenCalledTimes(1);
    });
});
