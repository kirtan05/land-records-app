import { authenticate, type Device } from "../auth";
import { error, json } from "../http";
import { enqueue } from "../jobs";

export async function requireDevice(
  request: Request,
  env: Env,
): Promise<Device | Response> {
  const device = await authenticate(request, env);
  return device ?? error("unauthorized", 401);
}

export async function postJob(request: Request, env: Env, device: Device): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { survey_uid?: unknown };
  const surveyUid = body.survey_uid;
  if (typeof surveyUid !== "string" || surveyUid.length === 0) {
    return error("survey_uid is required", 400);
  }
  return json(await enqueue(env, device.id, surveyUid));
}
