"""Synthetic curriculum and resource provider shared by learning-builder checks."""
import copy
import json

QUOTE = "Sampling measures a changing signal at a sequence of distinct times."
SOURCE = QUOTE + " A sample rate describes how many samples are taken each second. " * 12


def plan():
    return {"title": "Signal processing for recordings", "purpose": "Make sense of a small recorded signal.",
            "starting_point": "Check 1: the learner named a sample; check 2: frequency is still unknown.",
            "finish": "Independently plot a recording and explain its sample rate and frequency.",
            "in_scope": ["Sampling", "Reading a frequency plot"], "out_of_scope": ["Analog circuit design"],
            "assumptions": ["Basic Python needs checking during lesson one."], "follow_ons": ["Design a filter"],
            "lessons": [{"title": title, "objective": objective, "minutes": 30,
                         "prerequisites": [] if i == 0 else [1],
                         "evidence": [{"source": "s1", "locator": "Sampling introduction", "quote": QUOTE}],
                         "explanation": "A recorded signal is a list of measurements, each attached to a time.",
                         "worked_example": "At 10 samples per second, consecutive samples are 0.1 seconds apart: 1/10 = 0.1.",
                         "practice": "At 20 samples per second, how far apart are the samples?",
                         "practice_solution": "1/20 = 0.05 seconds.", "mastery_check": "What is the interval at 50 samples per second?",
                         "rubric": ["Uses the reciprocal rate.", "States 0.02 seconds with units."]}
                        for i, (title, objective) in enumerate([
                            ("Sampling", "Calculate the time between samples"), ("Frequency", "Explain a recording's frequency plot")])],
            "final": {"task": "Plot a new recording and explain its sample rate and frequency.",
                      "rubric": ["Correct sample interval with units.", "Explains the frequency plot independently."], "minutes": 25},
            "delayed_check": {"task": "Use a different recording to explain sample intervals and frequency.",
                              "rubric": ["Fresh correct explanation.", "No hint or worked solution needed."], "minutes": 10, "after_days": 3}}


class Model:
    def __init__(self):
        self.calls, self.fail, self.review_ok = [], False, True

    def __call__(self, prompt, engine, research, schema=None):
        self.calls.append((prompt, engine, research))
        if self.fail:
            raise RuntimeError("Synthetic provider limit; retry later.")
        task = prompt.split("\nTask: ", 1)[1].split("\nRequired JSON shape:", 1)[0]
        if task.startswith("Propose"):
            out = {"title": "Signal processing", "outcomes": [
                {"title": "Work with recordings", "finish": "Plot a new recording and explain it.", "exclusions": ["Circuit design"]},
                {"title": "General introduction", "finish": "Explain sampling and frequency with examples.", "exclusions": ["Advanced proofs"]}]}
        elif task.startswith("Ask 2"):
            out = {"questions": ["What is a sample?", "What does frequency mean?"]}
        elif task.startswith("Research") or task.startswith("Find up to"):
            out = {"outline": "Sampling, then frequency.", "sources": [
                {"id": "s1", "title": "A primary sampling guide", "url": "https://example.org/sampling", "locator": "Sampling introduction"}]}
        elif task.startswith("Create") or task.startswith("Repair"):
            out = plan()
        elif task.startswith("Correct review"):
            out = {"changes": [{"path": "/delayed_check/task", "value": "Use a fresh recording and explain it independently."}]}
        elif task.startswith("Review"):
            out = {"approved": self.review_ok, "issues": [] if self.review_ok else ["The final task is not supported."],
                   "checks": [{"lesson": i, "example_check": "1/10 = 0.1 seconds and 1/20 = 0.05 seconds.",
                               "assessment_check": "The fresh interval checks reciprocal-rate reasoning with units."} for i in (1, 2)]}
        else:
            raise AssertionError(task)
        return json.dumps(copy.deepcopy(out))


def fetch(url):
    return {"url": url, "text": SOURCE, "retrieved_at": 1900000000}
