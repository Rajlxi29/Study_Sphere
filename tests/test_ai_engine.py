import base64
import io
import unittest
import zipfile

import ai_engine
import fastapi_app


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


if __name__ == "__main__":
    unittest.main()
