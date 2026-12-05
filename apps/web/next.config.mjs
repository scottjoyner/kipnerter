/** Keep the production build's native worker fan-out bounded on X1-370. */
const nextConfig = {
  experimental: {
    cpus: 2,
  },
};

export default nextConfig;
