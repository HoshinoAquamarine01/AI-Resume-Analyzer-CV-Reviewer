import { Injectable, NotFoundException, BadRequestException, Logger, Inject, forwardRef } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import axios from "axios";
import { GoogleGenAI } from "@google/genai";
import { Resume, ResumeDocument } from "../../models/Resume";
import { ResumeAnalysis, ResumeAnalysisDocument } from "../../models/ResumeAnalysis";
import {
  getResumeAnalysisPrompt,
  getAtsOptimizationPrompt,
  getCoverLetterPrompt,
  getInterviewQuestionsPrompt,
  getJobMatchPrompt,
} from "../../prompts";

import { ActivityLogService } from "../activity-log/activity-log.service";
import { EventsGateway } from "../gateway/events.gateway";

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private ai: GoogleGenAI | null = null;
  private defaultModel = "gemini-3.5-flash";

  constructor(
    @InjectModel(Resume.name) private readonly resumeModel: Model<ResumeDocument>,
    @InjectModel(ResumeAnalysis.name) private readonly analysisModel: Model<ResumeAnalysisDocument>,
    private readonly configService: ConfigService,
    private readonly activityLogService: ActivityLogService,
    @Inject(forwardRef(() => EventsGateway))
    private readonly eventsGateway: EventsGateway
  ) {
    this.initGeminiClient();
  }

  private initGeminiClient() {
    const apiKey = this.configService.get<string>("GEMINI_API_KEY") || process.env.GEMINI_API_KEY;
    const model = this.configService.get<string>("GEMINI_MODEL") || process.env.GEMINI_MODEL;
    if (model) {
      this.defaultModel = model;
    }
    if (apiKey && apiKey !== "your_gemini_api_key_here") {
      this.ai = new GoogleGenAI({ apiKey });
      this.logger.log(`Initialized Gemini AI Service with model: ${this.defaultModel}`);
    } else {
      this.logger.warn("GEMINI_API_KEY is not configured or uses default placeholder in .env");
    }
  }

  private getClient(): GoogleGenAI {
    const apiKey = this.configService.get<string>("GEMINI_API_KEY") || process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === "your_gemini_api_key_here") {
      throw new BadRequestException(
        "GEMINI_API_KEY is missing or invalid. Please configure your GEMINI_API_KEY in the .env file."
      );
    }
    if (!this.ai) {
      this.ai = new GoogleGenAI({ apiKey });
    }
    return this.ai;
  }

  private getModelName(): string {
    return this.configService.get<string>("GEMINI_MODEL") || process.env.GEMINI_MODEL || this.defaultModel;
  }

  async tryHealResumeText(resume: ResumeDocument): Promise<string> {
    if (!resume.fileUrl) return "";

    try {
      let buffer: Buffer | null = null;
      if (resume.fileUrl.startsWith("http://") || resume.fileUrl.startsWith("https://")) {
        const resp = await axios.get(resume.fileUrl, { responseType: "arraybuffer" });
        buffer = Buffer.from(resp.data);
      } else {
        const cleanPath = resume.fileUrl.startsWith("/") ? resume.fileUrl.substring(1) : resume.fileUrl;
        const candidates = [
          path.join(process.cwd(), cleanPath),
          path.join(os.tmpdir(), cleanPath),
          path.join(os.tmpdir(), "uploads", "resumes", path.basename(cleanPath)),
        ];
        for (const c of candidates) {
          if (fs.existsSync(c)) {
            buffer = fs.readFileSync(c);
            break;
          }
        }
      }

      if (buffer && buffer.length > 0) {
        const client = this.getClient();
        const base64Data = buffer.toString("base64");
        const model = this.getModelName();
        const mimeType = resume.fileType === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "application/pdf";
        const res = await client.models.generateContent({
          model,
          contents: [
            {
              inlineData: {
                mimeType,
                data: base64Data,
              },
            },
            "Extract all readable text from this resume document accurately, maintaining section structure, bullet points, skills, experiences, and titles. Return ONLY the extracted plain text.",
          ],
        });
        const extracted = res?.text?.trim() || "";
        if (extracted.length >= 30) {
          await this.resumeModel.findByIdAndUpdate(resume._id, { extractedText: extracted });
          resume.extractedText = extracted;
          this.logger.log(`Auto-healed extractedText for resume ${resume._id} (${extracted.length} chars)`);
          return extracted;
        }
      }
    } catch (err: any) {
      this.logger.warn(`tryHealResumeText failed for resume ${resume._id}: ${err?.message || err}`);
    }
    return "";
  }

  private getResumeText(resume: ResumeDocument): string {
    if (resume.extractedText && resume.extractedText.trim().length > 20) {
      return resume.extractedText.trim();
    }

    const hasStructured =
      (resume.skills && resume.skills.length > 0) ||
      (resume.experience && resume.experience.length > 0) ||
      (resume.projects && resume.projects.length > 0);

    if (!hasStructured) {
      throw new BadRequestException(
        "Resume content is empty. The uploaded file text could not be extracted. Please re-upload your CV file."
      );
    }

    const parts: string[] = [];
    if (resume.title) parts.push(`Title: ${resume.title}`);
    if (resume.skills && resume.skills.length) parts.push(`Skills: ${resume.skills.join(", ")}`);
    if (resume.experience && resume.experience.length) parts.push(`Experience: ${resume.experience.join("; ")}`);
    if (resume.education && resume.education.length) parts.push(`Education: ${resume.education.join("; ")}`);
    if (resume.projects && resume.projects.length) parts.push(`Projects: ${resume.projects.join("; ")}`);
    if (resume.certifications && resume.certifications.length) parts.push(`Certifications: ${resume.certifications.join(", ")}`);
    if (resume.languages && resume.languages.length) parts.push(`Languages: ${resume.languages.join(", ")}`);

    return parts.join("\n");
  }

  private cleanAndParseJson<T>(rawText: string): T {
    try {
      let cleanText = rawText.trim();
      if (cleanText.startsWith("```json")) {
        cleanText = cleanText.replace(/^```json\s*/i, "").replace(/\s*```$/, "");
      } else if (cleanText.startsWith("```")) {
        cleanText = cleanText.replace(/^```\s*/, "").replace(/\s*```$/, "");
      }
      return JSON.parse(cleanText) as T;
    } catch (error) {
      this.logger.error(`Failed to parse Gemini response as JSON: ${rawText}`);
      throw new BadRequestException("Failed to parse AI response. Please ensure Gemini API key is valid and try again.");
    }
  }

  private async callGemini(prompt: string): Promise<string> {
    const client = this.getClient();
    const primary = this.getModelName();
    const fallbacks = ["gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"];
    const models = [primary, ...fallbacks.filter((m) => m !== primary)];

    let lastErr: any;
    for (const model of models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await client.models.generateContent({
            model,
            contents: prompt,
            config: { responseMimeType: "application/json" },
          });
          if (!response || !response.text) {
            throw new Error("Empty response returned from Gemini API");
          }
          if (model !== primary) this.logger.warn(`Used fallback Gemini model: ${model}`);
          return response.text;
        } catch (err: any) {
          lastErr = err;
          const msg = String(err?.message || err);
          const retryable = /\b(503|429|500)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand/i.test(msg);
          const notFound = /\b404\b|NOT_FOUND/i.test(msg);
          this.logger.warn(`Gemini [${model}] attempt ${attempt + 1} failed: ${msg.slice(0, 200)}`);
          if (notFound) break; // try next model
          if (!retryable) {
            throw new BadRequestException(`Gemini API Error: ${msg}`);
          }
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
    }
    this.logger.error(`Gemini API call failed on all models: ${lastErr?.message || lastErr}`);
    throw new BadRequestException(`Gemini API Error: ${lastErr?.message || "Failed to generate AI response"}`);
  }

  async analyzeResume(userId: string, resumeId: string) {
    const resume = await this.resumeModel.findById(resumeId);
    if (!resume) {
      throw new NotFoundException("Resume not found");
    }

    if (!resume.extractedText || resume.extractedText.trim().length < 30) {
      if (resume.fileUrl) {
        const healed = await this.tryHealResumeText(resume);
        if (healed) {
          resume.extractedText = healed;
        }
      }
    }

    const resumeText = this.getResumeText(resume);

    const prompt = getResumeAnalysisPrompt(resumeText);

    const rawResult = await this.callGemini(prompt);
    const parsed = this.cleanAndParseJson<{
      overallScore?: number;
      atsCompatibility?: number;
      strengths?: string[];
      weaknesses?: string[];
      missingSkills?: string[];
      keywordSuggestions?: string[];
      grammarIssues?: string[];
      formattingIssues?: string[];
      recommendedRoles?: string[];
      improvementTips?: string[];
    }>(rawResult);

    const overallScore = Math.min(100, Math.max(0, Math.round(parsed.overallScore ?? 75)));
    const atsCompatibility = Math.min(100, Math.max(0, Math.round(parsed.atsCompatibility ?? 75)));

    const analysis = await this.analysisModel.create({
      resumeId: new Types.ObjectId(resumeId),
      userId: new Types.ObjectId(userId),
      overallScore,
      atsCompatibility,
      strengths: parsed.strengths || [],
      weaknesses: parsed.weaknesses || [],
      missingSkills: parsed.missingSkills || [],
      keywordSuggestions: parsed.keywordSuggestions || [],
      grammarIssues: parsed.grammarIssues || [],
      formattingIssues: parsed.formattingIssues || [],
      recommendedRoles: parsed.recommendedRoles || [],
      improvementTips: parsed.improvementTips || [],
      analyzedAt: new Date(),
    });

    await this.resumeModel.findByIdAndUpdate(resumeId, {
      aiScore: overallScore,
      atsScore: atsCompatibility,
    });

    await this.activityLogService.createLog(userId, "RUN_AI_ANALYSIS", {
      resumeId,
      overallScore,
      atsCompatibility,
    });

    try {
      this.eventsGateway?.sendCvAnalysisComplete(userId, {
        analysisId: analysis._id,
        resumeId,
        overallScore,
        atsCompatibility,
      });
    } catch (err: any) {
      this.logger.warn(`Failed to push real-time CV analysis notification: ${err?.message}`);
    }

    return analysis;
  }

  async optimizeForAts(resumeId: string, jobDescription: string) {
    const resume = await this.resumeModel.findById(resumeId);
    if (!resume) {
      throw new NotFoundException("Resume not found");
    }

    if (!resume.extractedText || resume.extractedText.trim().length < 30) {
      if (resume.fileUrl) {
        const healed = await this.tryHealResumeText(resume);
        if (healed) {
          resume.extractedText = healed;
        }
      }
    }

    const resumeText = this.getResumeText(resume);

    const prompt = getAtsOptimizationPrompt(resumeText, jobDescription);

    const rawResult = await this.callGemini(prompt);
    const parsed = this.cleanAndParseJson<{
      atsScore?: number;
      matchingKeywords?: string[];
      missingKeywords?: string[];
      optimizedResumeText?: string;
      optimizationSuggestions?: string[];
    }>(rawResult);

    const newAtsScore = Math.min(100, Math.max(0, Math.round(parsed.atsScore ?? 80)));
    const optimizedText = parsed.optimizedResumeText || resumeText;

    await this.resumeModel.findByIdAndUpdate(resumeId, {
      extractedText: optimizedText,
      atsScore: newAtsScore,
    });

    return {
      atsScore: newAtsScore,
      matchingKeywords: parsed.matchingKeywords || [],
      missingKeywords: parsed.missingKeywords || [],
      extractedText: optimizedText,
      suggestions: parsed.optimizationSuggestions || [],
    };
  }

  async generateCoverLetter(
    resumeId: string,
    jobTitle: string,
    companyName: string,
    jobDescription: string
  ) {
    const resume = await this.resumeModel.findById(resumeId);
    if (!resume) {
      throw new NotFoundException("Resume not found");
    }

    if (!resume.extractedText || resume.extractedText.trim().length < 30) {
      if (resume.fileUrl) {
        const healed = await this.tryHealResumeText(resume);
        if (healed) {
          resume.extractedText = healed;
        }
      }
    }

    const resumeText = this.getResumeText(resume);

    const prompt = getCoverLetterPrompt(resumeText, jobTitle, companyName, jobDescription);

    const rawResult = await this.callGemini(prompt);
    const parsed = this.cleanAndParseJson<{
      coverLetter?: string;
      keyHighlights?: string[];
    }>(rawResult);

    return {
      coverLetter: parsed.coverLetter || "",
      keyHighlights: parsed.keyHighlights || [],
    };
  }

  async matchJobDescriptions(resumeId: string, jobDescriptions: string[]) {
    const resume = await this.resumeModel.findById(resumeId);
    if (!resume) {
      throw new NotFoundException("Resume not found");
    }

    if (!resume.extractedText || resume.extractedText.trim().length < 30) {
      if (resume.fileUrl) {
        const healed = await this.tryHealResumeText(resume);
        if (healed) {
          resume.extractedText = healed;
        }
      }
    }

    const resumeText = this.getResumeText(resume);

    const prompt = getJobMatchPrompt(resumeText, jobDescriptions);

    const rawResult = await this.callGemini(prompt);
    const parsed = this.cleanAndParseJson<
      Array<{
        index?: number;
        matchScore?: number;
        matchedSkills?: string[];
        missingSkills?: string[];
        recommendations?: string[];
      }>
    >(rawResult);

    return parsed.map((item, idx) => ({
      index: item.index ?? idx,
      matchScore: Math.min(100, Math.max(0, Math.round(item.matchScore ?? 70))),
      matchedSkills: item.matchedSkills || [],
      missingSkills: item.missingSkills || [],
      recommendations: item.recommendations || [],
    }));
  }

  async generateInterviewQuestions(resumeId: string, jobDescription: string) {
    const resume = await this.resumeModel.findById(resumeId);
    if (!resume) {
      throw new NotFoundException("Resume not found");
    }

    const resumeText = this.getResumeText(resume);

    const prompt = getInterviewQuestionsPrompt(resumeText, jobDescription);

    const rawResult = await this.callGemini(prompt);
    const parsed = this.cleanAndParseJson<{
      questions?: Array<{
        question: string;
        category?: string;
        purpose?: string;
        answerOutline?: string;
      }>;
      generalTips?: string[];
    }>(rawResult);

    return {
      questions: parsed.questions || [
        {
          question: `How does your experience align with the ${jobDescription.substring(0, 30)} role?`,
          category: "general",
          purpose: "Overall fit assessment",
          answerOutline: "Connect key achievements from resume to role requirements.",
        },
      ],
      generalTips: parsed.generalTips || ["Focus on quantifiable achievements during interview responses"],
    };
  }

  async improveResume(resumeId: string, section: string) {
    const resume = await this.resumeModel.findById(resumeId);
    if (!resume) {
      throw new NotFoundException("Resume not found");
    }

    const resumeText = this.getResumeText(resume);

    const prompt = `You are a Professional Resume Writer.
Improve and rewrite the "${section}" section of the candidate's resume to make it vastly more compelling, impact-driven, and recruiter-ready.

Full Resume Text:
"""
${resumeText}
"""

Target Section: "${section}"

Return ONLY a valid JSON object:
{
  "section": "${section}",
  "improvedContent": "Rewritten section content with impact bullet points...",
  "improvementsSummary": ["Added action verbs", "Included metrics"],
  "updatedFullText": "Full resume text with updated section..."
}

Return ONLY pure JSON.`;

    const rawResult = await this.callGemini(prompt);
    const parsed = this.cleanAndParseJson<{
      section?: string;
      improvedContent?: string;
      improvementsSummary?: string[];
      updatedFullText?: string;
    }>(rawResult);

    const newText = parsed.updatedFullText || `${resumeText}\n\n[Improved ${section}]:\n${parsed.improvedContent || ""}`;

    await this.resumeModel.findByIdAndUpdate(resumeId, {
      extractedText: newText,
    });

    return {
      section: section,
      improvedContent: parsed.improvedContent || "",
      improvementsSummary: parsed.improvementsSummary || [],
      extractedText: newText,
    };
  }

  async extractSkills(resumeId: string) {
    const resume = await this.resumeModel.findById(resumeId);
    if (!resume) {
      throw new NotFoundException("Resume not found");
    }

    const resumeText = this.getResumeText(resume);

    const prompt = `You are an AI Resume Skills Extractor.
Extract all technical skills, soft skills, frameworks/tools, and domain knowledge from the resume text.

Resume Text:
"""
${resumeText}
"""

Return ONLY a valid JSON object:
{
  "skills": ["TypeScript", "NestJS", "MongoDB", "REST APIs", "Git", "Problem Solving"],
  "technicalSkills": ["TypeScript", "NestJS", "MongoDB", "REST APIs"],
  "softSkills": ["Problem Solving", "Team Collaboration"],
  "toolsAndFrameworks": ["NestJS", "MongoDB", "Git"],
  "languages": ["English", "Vietnamese"]
}

Return ONLY pure JSON.`;

    const rawResult = await this.callGemini(prompt);
    const parsed = this.cleanAndParseJson<{
      skills?: string[];
      technicalSkills?: string[];
      softSkills?: string[];
      toolsAndFrameworks?: string[];
      languages?: string[];
    }>(rawResult);

    const extractedSkills = parsed.skills || [];

    if (extractedSkills.length > 0) {
      await this.resumeModel.findByIdAndUpdate(resumeId, {
        skills: Array.from(new Set([...(resume.skills || []), ...extractedSkills])),
      });
    }

    return {
      skills: extractedSkills,
      technicalSkills: parsed.technicalSkills || [],
      softSkills: parsed.softSkills || [],
      toolsAndFrameworks: parsed.toolsAndFrameworks || [],
      languages: parsed.languages || [],
    };
  }

  async streamInterviewFeedback(
    question: string,
    candidateAnswer: string,
    jobTitle: string,
    sessionType: string,
    onChunk: (chunk: string) => void
  ): Promise<string> {
    const client = this.getClient();
    const model = this.getModelName();

    const prompt = `You are an expert AI Interviewer for a ${jobTitle} role (${sessionType} interview).
The candidate was asked: "${question}"
The candidate answered: "${candidateAnswer}"

Provide constructiveness, concise feedback on their answer (strengths & areas of improvement), and follow up with the NEXT interview question.
Format your output cleanly in Markdown.

Start your response directly.`;

    try {
      const responseStream = await client.models.generateContentStream({
        model: model,
        contents: prompt,
      });

      let fullText = "";
      for await (const chunk of responseStream) {
        if (chunk.text) {
          fullText += chunk.text;
          onChunk(chunk.text);
        }
      }
      return fullText;
    } catch (err: any) {
      this.logger.error(`Error in streaming Gemini response: ${err?.message || err}`);
      const fallbackMsg = `[AI Feedback]: Thank you for your answer regarding "${question}". Good technical depth. Moving to the next question: How do you handle production incidents under pressure?`;
      onChunk(fallbackMsg);
      return fallbackMsg;
    }
  }
}
