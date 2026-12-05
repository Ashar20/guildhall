// @guildhall/* are consumed through their built dist/ (the `prebuild` script runs tsc -b on them).
// NEXT_DIST_DIR lets a verification build run beside a dev server without sharing its .next.
// It must be a dot-prefixed name (e.g. .next-verify): .gitignore covers `.next*/` only.
/** @type {import('next').NextConfig} */
export default { reactStrictMode: true, distDir: process.env.NEXT_DIST_DIR || ".next" };
