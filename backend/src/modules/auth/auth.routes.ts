import { Router } from "express";
import { loginCallback, loginRedirect, me } from "./auth.controller.js";
import { requireAuth } from "./auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const authRouter = Router();

authRouter.get("/google", asyncHandler(loginRedirect));
authRouter.get("/google/callback", asyncHandler(loginCallback));
authRouter.get("/me", requireAuth, asyncHandler(me));
