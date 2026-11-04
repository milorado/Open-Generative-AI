// Cast pictures and voices whose backend URL expired (BytePlus and Replicate
// outputs) go to fal storage from their Library copy before a request uses
// them. Browser only: it fetches the copy from this server.

import { uploadFile } from "../muapi.js";

const TYPES = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

/** (localUrl) → fal URL, for refUrls(). */
export function libraryCopyUploader(apiKey) {
  return async (localUrl) => {
    const response = await fetch(localUrl);
    if (!response.ok) throw new Error(`Could not read a cast file from the Library (${response.status})`);
    const blob = await response.blob();
    const name = localUrl.split("/").pop() || "cast.png";
    const ext = name.split(".").pop()?.toLowerCase();
    return uploadFile(apiKey, new File([blob], name, { type: blob.type || TYPES[ext] || "application/octet-stream" }));
  };
}
