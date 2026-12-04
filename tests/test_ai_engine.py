import base64
import io
import unittest
import zipfile
from unittest.mock import patch

import ai_engine
import fastapi_app


class _FakeRunner:
    def __init__(self, handler):
        self._handler = handler

    def invoke(self, messages):
        return self._handler(messages)


class _FakeLLM:
    def __init__(self, handler):
        self._handler = handler

    def with_structured_output(self, schema):
        return _FakeRunner(self._handler)


class TestAIEngineAndFastAPI(unittest.TestCase):
    def test_extract_txt_syllabus(self):
        payload = base64.b64encode(b"Module 1: Linear Algebra\nModule 2: Calculus").decode()
        text = ai_engine.extract_syllabus_text("course.txt", payload)
        self.assertIn("Linear Algebra", text)
        self.assertIn("Calculus", text)

    def test_extract_docx_syllabus(self):
        buf = io.BytesIO()
        xml = (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            "<w:body><w:p><w:r><w:t>Unit 1: Operating Systems</w:t></w:r></w:p></w:body>"
            "</w:document>"
        )
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("word/document.xml", xml)
        payload = base64.b64encode(buf.getvalue()).decode()
        text = ai_engine.extract_syllabus_text("os.docx", payload)
        self.assertEqual(text, "Unit 1: Operating Systems")

    def test_health_check_shape(self):
        health = fastapi_app.health_check()
        self.assertEqual(health["status"], "ok")
        self.assertIn("redis_connected", health)
        self.assertIn("model_loaded", health)

    def test_invoke_structured_retries_and_falls_back_on_503(self):
        calls = []

        def fake_get_model(name=None):
            def handler(_messages):
                calls.append(name)
                if name == ai_engine.PRIMARY_GEMINI_MODEL:
                    raise RuntimeError("503 UNAVAILABLE: high demand")
                return {"ok": True, "model": name}
            return _FakeLLM(handler)

        with patch.object(ai_engine, "_get_model", side_effect=fake_get_model), patch.object(
            ai_engine.time, "sleep", return_value=None
        ):
            res = ai_engine.invoke_structured_with_retry(ai_engine.MindMap, ["test"], max_retries=1)

        self.assertEqual(res["ok"], True)
        self.assertEqual(calls[:2], [ai_engine.PRIMARY_GEMINI_MODEL, ai_engine.PRIMARY_GEMINI_MODEL])
        self.assertEqual(calls[2], ai_engine.FALLBACK_GEMINI_MODELS[0])


if __name__ == "__main__":
    unittest.main()
