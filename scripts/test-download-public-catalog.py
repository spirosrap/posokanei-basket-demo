import importlib.util
from pathlib import Path
from subprocess import CompletedProcess
import unittest
from unittest.mock import call, patch

spec = importlib.util.spec_from_file_location("downloader", Path(__file__).with_name("download-public-catalog.py"))
downloader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(downloader)


class CatalogueExport(unittest.TestCase):
    def test_transient_wget_failures_retry_same_request(self):
        responses = [
            CompletedProcess([], 8, b"", b"  HTTP/1.1 503 Service Unavailable\n"),
            CompletedProcess([], 4, b"", b"network error\n"),
            CompletedProcess([], 0, b'{"total_products":2}', b""),
        ]
        with patch.object(downloader.shutil, "which", return_value="/usr/bin/wget"), \
                patch.object(downloader.subprocess, "run", side_effect=responses) as run, \
                patch.object(downloader.time, "sleep") as sleep:
            self.assertEqual(downloader.fetch("/meta/stats"), {"total_products": 2})
        self.assertEqual(run.call_count, 3)
        self.assertEqual(sleep.call_args_list, [call(2), call(5)])

    def test_wget_403_does_not_retry(self):
        denied = CompletedProcess([], 8, b"", b"  HTTP/1.1 403 Forbidden\n")
        with patch.object(downloader.shutil, "which", return_value="/usr/bin/wget"), \
                patch.object(downloader.subprocess, "run", return_value=denied) as run, \
                patch.object(downloader.time, "sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "/meta/stats returned HTTP 403"):
                downloader.fetch("/meta/stats")
        run.assert_called_once()
        sleep.assert_not_called()

    def collect(self, second_id, stats_failure=None):
        def fetch(path, **query):
            if path == "/meta/stats":
                if stats_failure:
                    raise stats_failure
                return {"timestamp": "sample"}
            if path == "/meta/categories":
                return {"categories": [{"category_id": "food", "depth": 0, "category_name": "Food"}]}
            if path == "/meta/retailers":
                return {"retailers": []}
            self.assertEqual((path, query["category"], query["countries"]), ("/products", "food", "GR"))
            page = query["page"]
            return {"page": page, "total": 2, "products": [{"id": "1" if page == 1 else second_id, "name": "item", "retailer_prices": [{"is_discount": page == 1}]}],
                    "has_next": page == 1}
        with patch.object(downloader, "fetch", fetch), patch.object(downloader.time, "sleep"):
            return downloader.export()

    def test_pages_and_collection_time(self):
        snapshot = self.collect("2")
        self.assertEqual(len(snapshot["products"]), 2)
        self.assertEqual(snapshot["coverage"]["root_categories"][0]["product_count"], 2)
        self.assertRegex(snapshot["generated_at"], r"T\d{2}:\d{2}:\d{2}\.\d{3}Z$")

    def test_verified_product_rows_supply_missing_summary(self):
        for failure in (None, downloader.TransientFetchError("/meta/stats returned HTTP 503")):
            with self.subTest(failure=failure):
                summary = self.collect("2", failure)["stats"]
                self.assertEqual(summary["total_products"], 2)
                self.assertEqual(summary["products_on_discount"], 1)
                self.assertEqual(summary["counts_source"], "collected_catalogue")
        with self.assertRaisesRegex(RuntimeError, "HTTP 403"):
            self.collect("2", RuntimeError("/meta/stats returned HTTP 403"))

    def test_repeated_page_does_not_count_as_complete(self):
        with self.assertRaisesRegex(ValueError, "1 unique vs 2 reported"):
            self.collect("1")


class PartialFoodPages(unittest.TestCase):
    def test_temporary_error_keeps_valid_prefix(self):
        first = {"page": 1, "has_next": True}
        with patch.object(downloader, "fetch", side_effect=[first, downloader.TransientFetchError("HTTP 502")]) as request, patch.object(downloader.time, "sleep"):
            self.assertEqual(downloader.collect_food_pages(), [first])
            self.assertEqual([call.kwargs["page"] for call in request.call_args_list], [1, 2])
            self.assertTrue(all("sort_by" not in call.kwargs for call in request.call_args_list))

    def test_first_page_failure_propagates(self):
        with patch.object(downloader, "fetch", side_effect=downloader.TransientFetchError("HTTP 502")):
            with self.assertRaises(downloader.TransientFetchError):
                downloader.collect_food_pages()


if __name__ == "__main__":
    unittest.main()
