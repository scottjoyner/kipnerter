import unittest
from scripts.portal_oidc_preflight import validate

ORIGIN = "https://idp.tailcb8954.ts.net"


def sample(url):
    assert url == ORIGIN + "/.well-known/openid-configuration"
    return {
        "issuer": ORIGIN,
        "authorization_endpoint": ORIGIN + "/authorize",
        "token_endpoint": ORIGIN + "/token",
        "jwks_uri": ORIGIN + "/.well-known/jwks.json",
    }


class OidcPreflightTests(unittest.TestCase):
    def test_valid_tailnet_provider(self):
        self.assertTrue(validate(ORIGIN, "https://kipnerter.com", sample)["validated"])

    def test_staging_is_distinct_and_requires_its_own_callback(self):
        stage = validate(ORIGIN, "https://staging.kipnerter.com", sample, "staging")
        self.assertEqual(stage["callback"], "https://staging.kipnerter.com/api/auth/callback/tailscale")
        with self.assertRaises(ValueError):
            validate(ORIGIN, "https://kipnerter.com", sample, "staging")
        with self.assertRaises(ValueError):
            validate(ORIGIN, "https://staging.kipnerter.com", sample, "production")

    def test_bad_issuer_and_callback_denied(self):
        for issuer in ("https://evil.com", "http://idp.tailcb8954.ts.net",
                       "https://idp.tailcb8954.ts.net.evil.org",
                       "https://idp.tailcb8954.ts.net/other",
                       "https://idp.tailcb8954.ts.net:8443"):
            with self.subTest(issuer=issuer), self.assertRaises(ValueError):
                validate(issuer, "https://kipnerter.com", sample)
        with self.assertRaises(ValueError):
            validate(ORIGIN, "https://evil.com", sample)

    def test_unexpected_oidc_keys_denied(self):
        for key, value in (
            ("issuer", "https://other.tailcb8954.ts.net"),
            ("jwks_uri", "https://attacker.com/jwks"),
            ("token_endpoint", "http://idp.tailcb8954.ts.net/token"),
        ):
            with self.subTest(key=key), self.assertRaises(ValueError):
                def tampered(url):
                    data = sample(url)
                    data[key] = value
                    return data
                validate(ORIGIN, "https://kipnerter.com", tampered)

    def test_missing_or_non_string_oidc_endpoints_denied(self):
        """Discovery documents with absent or malformed required endpoints fail closed."""
        for key in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            for value in (None, 7, ""):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    def tampered(url, key=key, value=value):
                        data = sample(url)
                        data[key] = value
                        return data
                    validate(ORIGIN, "https://kipnerter.com", tampered)
            with self.subTest(key=key, case="missing"), self.assertRaises(ValueError):
                def missing(url, key=key):
                    data = sample(url)
                    data.pop(key)
                    return data
                validate(ORIGIN, "https://kipnerter.com", missing)

    def test_oidc_endpoint_userinfo_query_fragment_denied(self):
        """Endpoint URLs with embedded credentials, query, or fragment fail closed."""
        for key in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            for value in (
                "https://evil.com@idp.tailcb8954.ts.net/authorize",
                ORIGIN + "/token?next=https://evil.com",
                ORIGIN + "/jwks#fragment",
            ):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    def tampered(url, key=key, value=value):
                        data = sample(url)
                        data[key] = value
                        return data
                    validate(ORIGIN, "https://kipnerter.com", tampered)


if __name__ == "__main__":
    unittest.main()
